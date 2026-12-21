// Loaded by the trusted local Windows PowerShell helper. The terminal client
// is associated with both the pseudo console and its job during CreateProcess.
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class MhPanelPty
{
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public int cb;
        public IntPtr reserved, desktop, title;
        public int x, y, width, height, columns, rows, attributes, flags;
        public short show, reservedBytes;
        public IntPtr reserved2, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfoEx { public StartupInfo info; public IntPtr attributes; }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits {
        public long processTime, jobTime;
        public int flags;
        public UIntPtr minWorkingSet, maxWorkingSet;
        public int activeProcessLimit;
        public UIntPtr affinity;
        public int priority, scheduling;
        public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }
    const string Kernel = "kernel32.dll";
    [DllImport(Kernel, SetLastError=true)] static extern bool CreatePipe(out IntPtr read, out IntPtr write, IntPtr attrs, int size);
    [DllImport(Kernel)] static extern int CreatePseudoConsole(int size, IntPtr input, IntPtr output, int flags, out IntPtr console);
    [DllImport(Kernel)] static extern int ResizePseudoConsole(IntPtr console, int size);
    [DllImport(Kernel)] static extern void ClosePseudoConsole(IntPtr console);
    [DllImport(Kernel, SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport(Kernel, SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport(Kernel)] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport(Kernel, SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(
        string executable, StringBuilder command, IntPtr security, IntPtr threadSecurity, bool inherit,
        int flags, IntPtr env, string cwd, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport(Kernel, SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);
    [DllImport(Kernel, SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref JobLimits limits, int size);
    [DllImport(Kernel)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport(Kernel)] static extern bool CloseHandle(IntPtr handle);
    [DllImport(Kernel)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport(Kernel, SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);

    static void Check(bool success) { if (!success) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    static void Release(ref IntPtr handle) {
        if (handle != IntPtr.Zero) { CloseHandle(handle); handle = IntPtr.Zero; }
    }
    static int Size(string raw) {
        string[] values = raw.Split(',');
        int x = Int32.Parse(values[0]), y = Int32.Parse(values[1]);
        if (values.Length != 2 || x < 1 || x > 1000 || y < 1 || y > 1000) throw new ArgumentException();
        return x | (y << 16);
    }
    static string Decode(string data) { return Encoding.UTF8.GetString(Convert.FromBase64String(data)); }

    // Follow CommandLineToArgvW quoting, including backslashes immediately
    // before a quote or the closing delimiter.
    static string Quote(string arg) {
        StringBuilder result = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char c in arg) {
            if (c == '\\') { backslashes++; continue; }
            if (c == '"') result.Append('\\', backslashes * 2 + 1);
            else result.Append('\\', backslashes);
            result.Append(c);
            backslashes = 0;
        }
        return result.Append('\\', backslashes * 2).Append('"').ToString();
    }
    static ProcessInfo Start(string[] header, IntPtr console, IntPtr job) {
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
        IntPtr list = Marshal.AllocHGlobal(size), jobList = Marshal.AllocHGlobal(IntPtr.Size);
        bool initialized = false;
        try {
            Check(InitializeProcThreadAttributeList(list, 2, 0, ref size));
            initialized = true;
            Marshal.WriteIntPtr(jobList, job);
            Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x20016), console, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000D), jobList, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            StartupInfoEx startup = new StartupInfoEx();
            startup.info.cb = Marshal.SizeOf(typeof(StartupInfoEx));
            // The helper itself has redirected pipes. Explicit null handles
            // instruct conhost to provide console handles to the client.
            startup.info.flags = 0x100; // STARTF_USESTDHANDLES
            startup.attributes = list;
            string executable = Decode(header[2]);
            StringBuilder command = new StringBuilder(Quote(executable));
            for (int i = 3; i < header.Length; ++i) command.Append(' ').Append(Quote(Decode(header[i])));
            ProcessInfo result;
            Check(CreateProcessW(executable, command, IntPtr.Zero, IntPtr.Zero, false,
                0x00080000, IntPtr.Zero, Decode(header[1]), ref startup, out result));
            return result;
        } finally {
            if (initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(list);
            Marshal.FreeHGlobal(jobList);
        }
    }
    public static int Run() {
        IntPtr inRead = IntPtr.Zero, inWrite = IntPtr.Zero, outRead = IntPtr.Zero, outWrite = IntPtr.Zero;
        IntPtr console = IntPtr.Zero, job = IntPtr.Zero;
        ProcessInfo client = new ProcessInfo();
        Thread drain = null;
        try {
            StreamReader control = new StreamReader(Console.OpenStandardInput(), Encoding.ASCII);
            string first = control.ReadLine();
            if (first == null) return 125;
            string[] header = first.Split(' ');
            Check(CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0));
            Check(CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0));
            Marshal.ThrowExceptionForHR(CreatePseudoConsole(Size(header[0]), inRead, outWrite, 0, out console));
            job = CreateJobObjectW(IntPtr.Zero, null);
            Check(job != IntPtr.Zero);
            JobLimits limits = new JobLimits();
            limits.flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(JobLimits))));
            FileStream output = new FileStream(new SafeFileHandle(outRead, true), FileAccess.Read);
            outRead = IntPtr.Zero;
            drain = new Thread(delegate() {
                try {
                    using (output) {
                        Stream target = Console.OpenStandardOutput();
                        byte[] bytes = new byte[8192]; int n;
                        while ((n = output.Read(bytes, 0, bytes.Length)) > 0) { target.Write(bytes, 0, n); target.Flush(); }
                    }
                } catch (IOException) { /* host disconnect or console shutdown */ }
            });
            drain.IsBackground = true; drain.Start();
            client = Start(header, console, job);
            Release(ref inRead); Release(ref outWrite); Release(ref client.thread);
            FileStream input = new FileStream(new SafeFileHandle(inWrite, true), FileAccess.Write);
            inWrite = IntPtr.Zero;
            Thread feed = new Thread(delegate() {
                try {
                    using (input) {
                        string line;
                        while ((line = control.ReadLine()) != null) {
                            if (line.StartsWith("I")) {
                                byte[] data = Convert.FromBase64String(line.Substring(1));
                                input.Write(data, 0, data.Length); input.Flush();
                            } else if (line.StartsWith("R")) Marshal.ThrowExceptionForHR(ResizePseudoConsole(console, Size(line.Substring(1))));
                            else break;
                            Console.Error.WriteLine("MH_PTY_OK");
                        }
                    }
                } catch (IOException) { /* host disconnect or console shutdown */ }
                catch (Exception) { /* a failed operation must close the session */ }
                finally { TerminateJobObject(job, 125); }
            });
            feed.IsBackground = true; feed.Start();
            Console.Error.WriteLine("MH_PTY_READY");
            Check(WaitForSingleObject(client.process, UInt32.MaxValue) == 0);
            int code; Check(GetExitCodeProcess(client.process, out code));
            return code;
        } finally {
            Release(ref inRead); Release(ref outWrite);
            Release(ref job); Release(ref client.thread); Release(ref client.process);
            if (console != IntPtr.Zero) ClosePseudoConsole(console);
            if (drain != null && drain.IsAlive) drain.Join();
            Release(ref inWrite); Release(ref outRead);
        }
    }
}
