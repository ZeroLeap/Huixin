"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");

// The v2.0.4 WebSocket executable binds INADDR_ANY. Use the shared C API in
// the same release over private pipes so only the app's HTTP server listens.
// This fixed source contains no paths, audio, or other user-supplied data.
const SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class HuixinSpeech {
    const string Dll = "sherpa-onnx-c-api.dll";
    const int Rate = 16000;

    // Layout from v2.0.4 include/sherpa-onnx/c-api/c-api.h (Windows x64).
    // Single-pointer sub-configs are represented by their one pointer field.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
    public struct Model {
        public IntPtr transducerEncoder, transducerDecoder, transducerJoiner;
        public string encoder, decoder;
        public IntPtr zipformer;
        public string tokens;
        public int threads;
        public IntPtr provider;
        public int debug;
        public IntPtr modelType, modelingUnit, bpeVocab, tokensBuf;
        public int tokensBufSize;
        public IntPtr nemoCtc, toneCtc, kaldi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Config {
        public int sampleRate, featureDim;
        public Model model;
        public IntPtr decodingMethod;
        public int maxActivePaths, enableEndpoint;
        public float silence1, silence2, minUtterance;
        public IntPtr hotwords;
        public float hotwordsScore;
        public IntPtr ctcGraph;
        public int ctcMaxActive;
        public IntPtr ruleFsts, ruleFars;
        public float blankPenalty;
        public IntPtr hotwordsBuf;
        public int hotwordsBufSize;
        public IntPtr dictDir, lexicon, homophoneFsts;
    }

    [DllImport("kernel32.dll")] static extern bool SetDefaultDllDirectories(uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern IntPtr AddDllDirectory(string dir);
    [DllImport(Dll)] static extern IntPtr SherpaOnnxGetVersionStr();
    [DllImport(Dll)] static extern IntPtr SherpaOnnxCreateOnlineRecognizer(ref Config c);
    [DllImport(Dll)] static extern void SherpaOnnxDestroyOnlineRecognizer(IntPtr r);
    [DllImport(Dll)] static extern IntPtr SherpaOnnxCreateOnlineStream(IntPtr r);
    [DllImport(Dll)] static extern void SherpaOnnxDestroyOnlineStream(IntPtr s);
    [DllImport(Dll)] static extern void SherpaOnnxOnlineStreamAcceptWaveform(IntPtr s, int rate, float[] pcm, int n);
    [DllImport(Dll)] static extern void SherpaOnnxOnlineStreamInputFinished(IntPtr s);
    [DllImport(Dll)] static extern void SherpaOnnxOnlineStreamSetOption(IntPtr s, string key, string value);
    [DllImport(Dll)] static extern int SherpaOnnxIsOnlineStreamReady(IntPtr r, IntPtr s);
    [DllImport(Dll)] static extern void SherpaOnnxDecodeOnlineStream(IntPtr r, IntPtr s);
    [DllImport(Dll)] static extern IntPtr SherpaOnnxGetOnlineStreamResult(IntPtr r, IntPtr s);
    [DllImport(Dll)] static extern void SherpaOnnxDestroyOnlineRecognizerResult(IntPtr result);
    [DllImport(Dll)] static extern int SherpaOnnxOnlineStreamIsEndpoint(IntPtr r, IntPtr s);
    [DllImport(Dll)] static extern void SherpaOnnxOnlineStreamReset(IntPtr r, IntPtr s);

    sealed class Utterance {
        public IntPtr handle;
        public int segment;
    }

    static string Text(IntPtr r, IntPtr s) {
        IntPtr result = SherpaOnnxGetOnlineStreamResult(r, s);
        if (result == IntPtr.Zero) throw new InvalidOperationException();
        try {
            // The first field is a NUL-terminated UTF-8 string owned by result.
            IntPtr p = Marshal.ReadIntPtr(result);
            int n = 0;
            while (Marshal.ReadByte(p, n) != 0) n++;
            byte[] utf8 = new byte[n];
            Marshal.Copy(p, utf8, 0, n);
            return Encoding.UTF8.GetString(utf8);
        } finally {
            SherpaOnnxDestroyOnlineRecognizerResult(result);
        }
    }

    static string JsonString(string value) {
        var sb = new StringBuilder(value.Length + 2);
        sb.Append('"');
        for (int i = 0; i < value.Length; i++) {
            char ch = value[i];
            switch (ch) {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (ch < 0x20) sb.Append("\\u").Append(((int)ch).ToString("x4"));
                    else sb.Append(ch);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }

    static void Recognize(IntPtr r, BinaryReader input, StreamWriter output) {
        var streams = new Dictionary<int, Utterance>();
        var tail = new float[Rate * 8 / 10]; // Same 0.8 s padding as the official server.
        try {
            output.WriteLine("{\"ready\":true}");
            for (;;) {
                // Little-endian: id, byte count, then normalized float32 samples.
                byte[] header = input.ReadBytes(8);
                if (header.Length == 0) return;
                if (header.Length != 8) throw new EndOfStreamException();
                int id = BitConverter.ToInt32(header, 0);
                int size = BitConverter.ToInt32(header, 4);
                if (id < 1 || size < -1 || size > 1048576 || (size > 0 && size % 4 != 0))
                    throw new InvalidDataException();

                Utterance u;
                if (!streams.TryGetValue(id, out u)) {
                    if (size < 0) continue;
                    if (size == 0) {
                        output.WriteLine("{\"id\":" + id + ",\"done\":true}");
                        continue;
                    }
                    u = new Utterance { handle = SherpaOnnxCreateOnlineStream(r) };
                    if (u.handle == IntPtr.Zero) throw new InvalidOperationException();
                    streams.Add(id, u);
                }

                IntPtr s = u.handle;
                if (size > 0) {
                    byte[] bytes = input.ReadBytes(size);
                    if (bytes.Length != size) throw new EndOfStreamException();
                    float[] pcm = new float[size / 4];
                    Buffer.BlockCopy(bytes, 0, pcm, 0, size);
                    SherpaOnnxOnlineStreamAcceptWaveform(s, Rate, pcm, pcm.Length);
                } else if (size == 0) {
                    SherpaOnnxOnlineStreamAcceptWaveform(s, Rate, tail, tail.Length);
                    // Paraformer uses is_final to decode even a short last chunk.
                    SherpaOnnxOnlineStreamSetOption(s, "is_final", "1");
                    SherpaOnnxOnlineStreamInputFinished(s);
                }
                while (size >= 0 && SherpaOnnxIsOnlineStreamReady(r, s) == 1) {
                    SherpaOnnxDecodeOnlineStream(r, s);
                    bool endpoint = size > 0 && SherpaOnnxOnlineStreamIsEndpoint(r, s) == 1;
                    bool final = endpoint || (size == 0 && SherpaOnnxIsOnlineStreamReady(r, s) == 0);
                    string text = Text(r, s);
                    if (text.Length > 0) {
                        output.WriteLine("{\"id\":" + id + ",\"text\":" + JsonString(text) + ",\"segment\":" + u.segment + ",\"is_final\":" + (final ? "true" : "false") + "}");
                        if (endpoint) u.segment++;
                    }
                    if (endpoint) SherpaOnnxOnlineStreamReset(r, s);
                }
                if (size <= 0) {
                    streams.Remove(id);
                    SherpaOnnxDestroyOnlineStream(s);
                    if (size == 0) output.WriteLine("{\"id\":" + id + ",\"done\":true}");
                }
            }
        } finally {
            foreach (var u in streams.Values) SherpaOnnxDestroyOnlineStream(u.handle);
        }
    }

    public static void Run(string binDir, string modelDir, int threads) {
        // Restrict native lookup to System32 and the verified release folder.
        if (!SetDefaultDllDirectories(0xc00) || AddDllDirectory(binDir) == IntPtr.Zero)
            throw new InvalidOperationException("DLL directory unavailable");
        if (IntPtr.Size != 8 || Marshal.SizeOf(typeof(Config)) != 280 ||
            Marshal.PtrToStringAnsi(SherpaOnnxGetVersionStr()) != "2.0.4")
            throw new InvalidOperationException("Incompatible sherpa-onnx runtime");
        // Use Unicode for the directory and fixed ASCII names for native file I/O.
        Directory.SetCurrentDirectory(modelDir);
        var c = new Config { sampleRate = Rate, featureDim = 80, enableEndpoint = 1 };
        c.model = new Model { threads = threads, tokens = "tokens.txt",
            encoder = "encoder.int8.onnx", decoder = "decoder.int8.onnx" };
        IntPtr r = SherpaOnnxCreateOnlineRecognizer(ref c);
        if (r == IntPtr.Zero) throw new InvalidOperationException("Cannot initialize recognizer");
        try {
            using (var input = new BinaryReader(Console.OpenStandardInput()))
            using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false))) {
                output.AutoFlush = true;
                Recognize(r, input, output);
            }
        } finally {
            SherpaOnnxDestroyOnlineRecognizer(r);
        }
    }
}
`;

// Pass the constant type definition separately to keep the command line short.
// In particular, a large -EncodedCommand can add seconds to the first recording.
const PROGRAM = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition $env:HUIXIN_ASR_SOURCE
[HuixinSpeech]::Run($env:HUIXIN_ASR_BIN, $env:HUIXIN_ASR_MODEL, [int]$env:HUIXIN_ASR_THREADS)
`;

function spawnSherpa({ binDir, modelDir, numThreads }) {
  if (!path.isAbsolute(binDir) || !path.isAbsolute(modelDir) ||
      !Number.isInteger(numThreads) || numThreads < 1 || numThreads > 8) {
    throw new TypeError("Invalid sherpa-onnx configuration");
  }
  const root = process.env.SystemRoot || "C:\\Windows";
  const system = path.join(root, "System32");
  const executable = path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
  return spawn(executable, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PROGRAM,
  ], {
    cwd: system, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"],
    env: {
      SystemRoot: root, WINDIR: root, PATH: system + ";" + path.dirname(executable),
      TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE,
      HUIXIN_ASR_SOURCE: SOURCE, HUIXIN_ASR_BIN: binDir,
      HUIXIN_ASR_MODEL: modelDir, HUIXIN_ASR_THREADS: String(numThreads),
    },
  });
}

module.exports = { spawnSherpa };
