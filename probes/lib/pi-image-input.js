"use strict";

// Shared by the upload-to-prompt bridge and the embedded SDK boundary.
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_TOTAL = 12 * 1024 * 1024;
const MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
function invalid(message) { return Object.assign(new Error(message), {code: "PI_IMAGE_INVALID", statusCode: 400}); }
function modelInput(model) {
  // Missing metadata is unknown, not a text-only declaration. Include image
  // transport for a user-initiated attempt; never drop an uploaded image silently.
  return !Array.isArray(model?.input) || model.input.includes("image") ? ["text", "image"] : ["text"];
}
function imageMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}
function validatePiImages(images, model) {
  if (images == null) return [];
  if (!Array.isArray(images) || images.length > 8) throw invalid("一次最多 8 个图片附件");
  if (images.length && !modelInput(model).includes("image")) throw Object.assign(invalid("当前模型已明确配置为仅文字输入，请核对模型来源的图片输入设置"), {code: "PI_IMAGE_UNSUPPORTED"});
  let total = 0;
  return images.map(image => {
    if (!image || image.type !== "image" || !MIMES.has(image.mimeType) || typeof image.data !== "string"
      || image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || image.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) throw invalid("图片附件格式无效");
    const bytes = Buffer.from(image.data, "base64");
    total += bytes.length;
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || total > MAX_IMAGE_TOTAL) throw invalid("图片附件超出大小限制");
    if (imageMime(bytes) !== image.mimeType) throw invalid("图片内容与声明格式不一致，请重新上传");
    return {type: "image", data: image.data, mimeType: image.mimeType};
  });
}
module.exports = {modelInput, validatePiImages};
