"use strict";

const crypto = require("crypto");
const fs = require("node:fs");
const { imageWireKind } = require("./engines");
const { snapshotInput } = require("./tasks");
const { SPACE_PREPARED, prepareSpaceInput, validateSpaceExecution } = require("./spaces");
const { resolveGroupTargets } = require("./group-chat");
const { MAX_IMAGE_COUNT, MAX_IMAGE_TOTAL, assertAttachmentLimits } = require("./attachments");
const IMAGE_INTAKE = Symbol("trusted-image-input");
const RESUME_IMAGE_INPUT = Symbol("trusted-resume-image-input");
const IMAGE_EVIDENCE = Symbol("trusted-queued-image-evidence");
const fail = (statusCode, message, code = "IMAGE_INPUT_REJECTED") => Object.assign(new Error(message), { statusCode, code });
const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

function attachImageInput(relay) {
  function cancelled(signal) {
    if (signal?.aborted || relay.closing) throw fail(409, "图片能力核对已取消，未提交任务");
    relay.assertPersistenceWritable?.();
  }
  // Only trust this request's verified bytes while both the index record and
  // the actual file are unchanged. No shared cache across tasks or dispatch.
  function imageVersion(file, rec) {
    const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!st?.isFile() || st.nlink !== 1n) throw fail(409, "图片附件已改变，请重新上传");
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, rec.id, rec.bytes, rec.mime, rec.sha256].join(":");
  }
  function readImage(id, owner, reads, keepBuffer = false) {
    if (!reads || !relay.files.absPath) return relay.files.readImageForTransfer(id, owner);
    const rec = relay.files.get(id);
    if (!rec || rec.id !== id || rec.sessionId !== owner || rec.kind !== "image") throw fail(400, "图片附件归属无效");
    const file = relay.files.absPath(id);
    if (!file) throw fail(400, "图片附件无效");
    const version = imageVersion(file, rec), cached = reads.get(id);
    if (cached && cached.owner === owner && cached.file === file && cached.version === version &&
        (!keepBuffer || cached.read.buffer)) return cached.read;
    const read = relay.files.readImageForTransfer(id, owner);
    if (version !== imageVersion(file, rec) || (cached && (cached.owner !== owner ||
        cached.read.sha256 !== read.sha256 || cached.read.bytes !== read.bytes || cached.read.mime !== read.mime))) {
      throw fail(409, "图片内容版本已改变，请重新上传");
    }
    const evidence = { id, sha256: read.sha256, bytes: read.bytes, mime: read.mime };
    reads.set(id, { owner, file, version, read: keepBuffer ? read : evidence });
    return read;
  }
  relay.imageInputEvidence = (id, owner, reads, keepBuffer = false) => {
    const { sha256, bytes, mime } = readImage(id, owner, reads, keepBuffer);
    return { id, sha256, bytes, mime };
  };
  function acpTarget(session, engine, memberId) {
    const lane = memberId && relay.store.state.sessions?.[session.groupLanes?.[memberId]];
    const target = lane || session;
    const sibling = !lane && memberId && session.groupParentMemberId && session.groupParentMemberId !== memberId;
    const nativeId = sibling ? null : target.nativeIds?.[engine] || (target.engine === engine ? target.nativeId : null);
    const wire = imageWireKind(engine, nativeId);
    // Unbound members can share one metadata-only handshake. Live sessions
    // may have negotiated different capabilities even on the same wire.
    const key = nativeId ? JSON.stringify([wire, target.id, nativeId]) : wire;
    return { sessionId: target.id, nativeId, wire, key };
  }
  function selection(sessionId, body, workflow = false, reads = body?.[IMAGE_INTAKE]?.imageReads) {
    const session = relay.getSession(sessionId), state = relay.store.state;
    const prepared = prepareSpaceInput(relay, session, body || {}, { workflow });
    const input = snapshotInput(prepared, session, state.settings, state.projects, { workflow });
    validateSpaceExecution(relay, session, input);
    const ids = [...new Set([...(input.attachments || []), ...(input.references || []).map(ref => typeof ref === "string" ? ref : ref?.id)].filter(Boolean))];
    const records = ids.map(id => {
      const rec = relay.files.get(id);
      if (!rec || rec.sessionId !== session.id) throw fail(400, "附件归属无效，未提交任务");
      return rec;
    });
    assertAttachmentLimits(records);
    const images = records.filter(rec => rec.kind === "image")
      .map(rec => relay.imageInputEvidence(rec.id, session.id, reads, !workflow && !!session.spaceId && !session.groupLane));
    if (images.reduce((sum, image) => sum + image.bytes, 0) > MAX_IMAGE_TOTAL) throw fail(400, "图片附件超过数量或大小限制");
    const binding = relay.nativeExecutionBinding(input.engine);
    const source = input.engine === "pi" ? relay.modelSources?.get(input.sourceConnectionId) : null;
    if (images.length && source && input.sourceConnectionRevision != null && source.revision !== input.sourceConnectionRevision) {
      throw fail(409, "Pi 模型来源版本已变化，请重新确认图片任务");
    }
    const { groupTurn: _groupTurn, groupContext: _groupContext, parallelPeers: _parallelPeers, memberBriefHash: _memberBriefHash, ...signedInput } = input;
    const acp = images.length && relay._protocol(input.engine) === "acp" ? acpTarget(session, input.engine, workflow ? null : input.memberId) : null;
    const signature = hash({ sessionId, project: session.project, spaceId: session.spaceId, memberId: session.memberId, acp: acp?.key,
      spaceRevision: state.spaces?.[session.spaceId]?.revision, toolConfiguration: relay.modelToolConfigurationBinding?.(), input: signedInput, images, binding,
      sourceBinding: source ? { id: source.id, revision: source.revision, enabled: source.enabled, api: source.api,
        modelInput: source.models?.find(model => model.id === input.model)?.input } : null });
    return { session, prepared, input, images, binding, signature, acp };
  }
  function existing(sessionId, input) {
    return input?.clientRequestId && Object.values(relay.store.state.tasks || {}).find(task => task.sessionId === sessionId
      && task.input?.clientRequestId === String(input.clientRequestId) && !task.input?.command && !input.command);
  }
  relay.prepareImageInput = async (sessionId, body, { signal, workflow = false, force = false, imageReads = body?.[IMAGE_INTAKE]?.imageReads || new Map() } = {}) => {
    cancelled(signal);
    if (existing(sessionId, body)) return body;
    const selected = selection(sessionId, body, workflow, imageReads);
    if (!selected.images.length) return body;
    if (body?.[IMAGE_INTAKE]) {
      const pin = body[IMAGE_INTAKE];
      if (pin.sessionId !== sessionId || pin.signature !== selected.signature || pin.binding !== selected.binding) throw fail(409, "图片输入核对结果已过期，请重新提交");
      return body;
    }
    const frozen = { ...selected.prepared, ...selected.input };
    // The selected ACP engine may also be the first recipient in a broadcast.
    // Share negotiation, but check the mode of every member separately.
    const probes = new Map();
    function capabilities(engine, binding, target) {
      const project = selected.session.project;
      const key = JSON.stringify([engine, binding, project, target.key]);
      if (!probes.has(key)) probes.set(key, relay.registry.imageCapabilities(engine,
        { project, nativeId: target.nativeId, sessionId: target.sessionId, signal, force }));
      return probes.get(key);
    }
    if (relay._protocol(selected.input.engine) === "acp") {
      if (selected.input.engine === "dsh") throw fail(400, "当前 DSH 接入不支持图片；草稿和附件已保留", "ACP_IMAGE_UNSUPPORTED");
      const { nativeId } = selected.acp;
      const result = await capabilities(selected.input.engine, selected.binding, selected.acp);
      cancelled(signal);
      if (Array.isArray(result.executionModes) && !result.executionModes.includes(selected.input.executionMode)) {
        throw fail(400, "当前原生接入无法保证所选执行权限；未发送，请选择受支持的权限模式", "IMAGE_EXECUTION_MODE_UNSUPPORTED");
      }
      if (result.image !== true) throw fail(400, selected.input.engine === "antigravity" && /^agy-\d+$/.test(nativeId || "")
        ? "旧 Antigravity 文字桥接会话不支持图片，请新建对话使用原生 ACP；草稿和附件已保留"
        : `当前 Agent 的实际接入未声明支持图片${result.wire ? `（${result.wire}）` : ""}；未发送，草稿和附件已保留`, "ACP_IMAGE_UNSUPPORTED");
    } else if (selected.input.engine === "pi") {
      const source = relay.modelSources.get(selected.input.sourceConnectionId);
      const model = source?.models?.find(row => row.id === selected.input.model);
      if (!model || source.enabled === false) throw fail(400, "请先选择有效的 Pi 模型来源及模型");
      if (Array.isArray(model.input) && !model.input.includes("image")) throw fail(400, "当前 Pi 模型已声明仅文字输入；未发送，附件已保留");
    }
    cancelled(signal);
    const groupAcpMembers = {};
    const space = selected.session.spaceId && relay.store.state.spaces ? relay.store.state.spaces[selected.session.spaceId] : null;
    if (!workflow && space && Array.isArray(space.members) && space.members.length >= 2) {
      const plan = resolveGroupTargets(space, body);
      if (plan.isGroup && plan.targets.length >= 2) {
        for (const mem of plan.targets) {
          if (!mem || relay._protocol(mem.engine) !== "acp") continue;
          if (mem.engine === "dsh") { groupAcpMembers[mem.id] = { ok: false, reason: "DSH 不支持图片" }; continue; }
          const target = acpTarget(selected.session, mem.engine, mem.id);
          const binding = relay.nativeExecutionBinding(mem.engine);
          const result = await capabilities(mem.engine, binding, target);
          cancelled(signal);
          const modeOk = !Array.isArray(result.executionModes) || result.executionModes.includes(mem.executionMode);
          groupAcpMembers[mem.id] = { ok: result.image === true && modeOk, binding, targetKey: target.key };
        }
      }
    }
    const current = selection(sessionId, frozen, workflow, imageReads);
    if (current.signature !== selected.signature) throw fail(409, "图片、项目或连接配置已变化，请重新提交");
    return {
      ...frozen,
      [IMAGE_INTAKE]: {
        sessionId,
        signature: current.signature,
        binding: current.binding,
        imageReads,
        workflow,
        ...(Object.keys(groupAcpMembers).length ? { groupAcpMembers } : {}),
      },
    };
  };
  relay.assertImageInputIntake = (sessionId, input, original = input) => {
    if (existing(sessionId, input)) return input;
    // The scheduler supplies the resolved snapshot, then always freezes its
    // evidence. Only ACP needs an additional admission proof.
    if (input !== original && input.engine && relay._protocol(input.engine) !== "acp") return input;
    const candidate = original?.[SPACE_PREPARED] && !input?.[SPACE_PREPARED]
      ? { ...input, [SPACE_PREPARED]: true }
      : input;
    const selected = selection(sessionId, candidate, Boolean(original?.workflowId || original?.[IMAGE_INTAKE]?.workflow), original?.[IMAGE_INTAKE]?.imageReads);
    if (!selected.images.length || relay._protocol(selected.input.engine) !== "acp") return input;
    const pin = original?.[IMAGE_INTAKE];
    if (!pin || pin.sessionId !== sessionId || pin.signature !== selected.signature || pin.binding !== selected.binding) {
      throw fail(409, "图片输入尚未按当前连接核对，请重新提交；草稿和附件已保留");
    }
    return input;
  };
  relay.freezeImageInputEvidence = (sessionId, input, workflow = false, original = input) => {
    const candidate = original?.[SPACE_PREPARED] && !input?.[SPACE_PREPARED]
      ? { ...input, [SPACE_PREPARED]: true }
      : input;
    const selected = selection(sessionId, candidate, workflow, original?.[IMAGE_INTAKE]?.imageReads);
    return selected.images.length ? { version: 1, ownerSessionId: sessionId, images: selected.images } : null;
  };
  relay.assertQueuedImageEvidence = (sessionId, attachmentIds, evidence) => {
    const ids = [...new Set(attachmentIds || [])].sort();
    if (!ids.length) return;
    if (evidence?.version !== 1 || evidence.ownerSessionId !== sessionId || !Array.isArray(evidence.images)
      || JSON.stringify(evidence.images.map(image => image.id).sort()) !== JSON.stringify(ids)) {
      throw fail(409, "排队图片缺少准确版本证据，请重新提交；本轮未发送", "IMAGE_EVIDENCE_MISSING");
    }
    for (const image of evidence.images) {
      const current = relay.files.readImageForTransfer(image.id, sessionId);
      if (current.sha256 !== image.sha256 || current.mime !== image.mime || current.bytes !== image.bytes) throw fail(409, "排队图片内容或格式已变化，请重新提交；本轮未发送", "IMAGE_EVIDENCE_CHANGED");
    }
  };
  relay.rebindImageInput = (sourcePrepared, targetSessionId, body) => {
    const pin = sourcePrepared?.[IMAGE_INTAKE];
    if (!pin) throw fail(409, "图片传递缺少已核对的来源，请重新确认工作流");
    // Workflow acceptance clears its temporary cache before retaining pins.
    // Subsequent steps must not repopulate it or reuse another step's bytes.
    const imageReads = pin.imageReads?.size ? pin.imageReads : new Map();
    const source = selection(pin.sessionId, sourcePrepared, Boolean(pin.workflow), imageReads);
    if (source.signature !== pin.signature || source.binding !== pin.binding) throw fail(409, "来源图片或连接配置已变化，请重新确认工作流");
    const target = selection(targetSessionId, body, true, imageReads);
    for (const key of ["engine", "model", "effort", "executionMode", "sourceConnectionId", "sourceConnectionRevision", "accountConnectionId"]) {
      if ((target.input[key] ?? null) !== (source.input[key] ?? null)) throw fail(409, "目标图片任务配置与核对结果不一致");
    }
    const imageSet = images => images.map(image => `${image.mime}:${image.bytes}:${image.sha256}`).sort();
    if (target.binding !== source.binding || target.acp?.wire !== source.acp?.wire || target.session.project !== source.session.project
      || (target.session.spaceId || null) !== (source.session.spaceId || null)
      || JSON.stringify(imageSet(target.images)) !== JSON.stringify(imageSet(source.images))) throw fail(409, "目标图片归属或内容与核对结果不一致");
    return { ...body, ...target.input, [IMAGE_INTAKE]: { sessionId: targetSessionId, signature: target.signature,
      binding: target.binding, workflow: true, imageReads } };
  };
  relay.rebindGroupLaneImageInput = (sourcePrepared, targetLaneSessionId, laneBody) => {
    const pin = sourcePrepared?.[IMAGE_INTAKE];
    if (!pin) throw fail(409, "群聊图片输入尚未核对，请重新提交");
    const source = selection(pin.sessionId, sourcePrepared, Boolean(pin.workflow));
    if (source.signature !== pin.signature || source.binding !== pin.binding) throw fail(409, "来源图片或连接配置已变化，请重新提交");
    const imageReads = pin.imageReads || new Map();
    const target = selection(targetLaneSessionId, laneBody, false, imageReads);
    const imageSet = images => images.map(image => `${image.mime}:${image.bytes}:${image.sha256}`).sort();
    if (target.session.project !== source.session.project
      || (target.session.spaceId || null) !== (source.session.spaceId || null)
      || JSON.stringify(imageSet(target.images)) !== JSON.stringify(imageSet(source.images))) {
      throw fail(409, "群聊成员图片内容或项目归属不一致");
    }
    if (relay._protocol(target.input.engine) === "acp") {
      const memId = target.input.memberId;
      const directMatch = target.input.engine === source.input.engine && target.binding === source.binding && target.acp.key === source.acp?.key;
      const groupCheck = memId && pin.groupAcpMembers ? pin.groupAcpMembers[memId] : null;
      if (groupCheck?.ok && (groupCheck.binding !== target.binding || groupCheck.targetKey !== target.acp.key)) {
        throw fail(409, "群聊图片目标接入已变化，请重新确认");
      }
      if (groupCheck ? !groupCheck.ok : !directMatch) return null;
    }
    return {
      ...target.prepared,
      ...target.input,
      [SPACE_PREPARED]: true,
      [IMAGE_INTAKE]: { sessionId: targetLaneSessionId, signature: target.signature, binding: target.binding, workflow: false, imageReads },
    };
  };
  relay.prepareResumeImageInput = async (taskId, body, options) => {
    const task = relay.store.state.tasks?.[taskId];
    if (!task) throw fail(404, "任务不存在");
    const session = relay.store.state.sessions?.[task.sessionId];
    const alreadyReachedEngine = Boolean(task.startedAt && task.nativeId
      && (session?.messages || []).some(m => m && m.role === "agent" && m.taskId === task.id && m.nativeRun));
    if (alreadyReachedEngine) return body;
    if (relay._protocol(task.input?.engine) !== "acp") return body;
    const prepared = await relay.prepareImageInput(task.sessionId, { ...task.input, clientRequestId: body?.clientRequestId || null }, { ...options, force: true });
    return prepared?.[IMAGE_INTAKE] ? { ...body, [RESUME_IMAGE_INPUT]: prepared } : body;
  };
  relay.copyImageAttachments = ({ sourceSessionId, targetSessionId, attachmentIds, sourcePrepared }) => {
    relay.getSession(sourceSessionId); relay.getSession(targetSessionId);
    const ids = [...new Set(attachmentIds || [])];
    if (ids.length > MAX_IMAGE_COUNT) throw fail(400, "一次最多 8 个图片附件");
    const reads = ids.map(id => ({ id, ...readImage(id, sourceSessionId, sourcePrepared?.[IMAGE_INTAKE]?.imageReads, true) }));
    if (reads.reduce((sum, item) => sum + item.buffer.length, 0) > MAX_IMAGE_TOTAL) throw fail(400, "图片附件总大小超限");
    const copied = [], bindings = [];
    try {
      for (const item of reads) {
        const meta = relay.files.add({ sessionId: targetSessionId, name: item.name, mime: item.mime, data: item.buffer, currentIds: copied });
        copied.push(meta.id);
        bindings.push({ sourceOwnerSessionId: sourceSessionId, sourceAttachmentId: item.id, targetOwnerSessionId: targetSessionId,
          targetAttachmentId: meta.id, sha256: item.sha256 });
      }
    } catch (error) {
      for (const id of copied) relay.files.remove(id, targetSessionId);
      throw error;
    }
    return { ids: copied, bindings };
  };
  relay.copyManagedImageAttachments = ({ parentSessionId, parentTaskId, parentTurnId, parentUserMessageId, sourceAttachmentIds, childSessionId }) => {
    const job = relay.getJob(parentSessionId), child = relay.getSession(childSessionId);
    if (!job || job.taskId !== parentTaskId || job.turnId !== parentTurnId || job.userMessageId !== parentUserMessageId
      || child.managedOrigin?.parentSessionId !== parentSessionId || (sourceAttachmentIds || []).some(id => !job.imageAttachmentIds?.includes(id))) {
      throw fail(409, "父回合图片归属已变化，未创建无图子任务");
    }
    return relay.copyImageAttachments({ sourceSessionId: parentSessionId, targetSessionId: childSessionId, attachmentIds: sourceAttachmentIds });
  };
}

module.exports = { attachImageInput, IMAGE_INTAKE, RESUME_IMAGE_INPUT, IMAGE_EVIDENCE };
