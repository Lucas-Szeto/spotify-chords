// audio-capture: record what one process (and its child processes) is playing.
//
//   audio-capture --process Spotify [--seconds 20]
//   audio-capture --pid 1234        [--seconds 20]
//
// stdout: mono 32-bit float little-endian samples at 48 kHz (nothing else).
// stderr: one status line per event, e.g. "rate 48000", "done frames=960000 peak=0.71".
// Exit codes: 0 ok, 2 bad arguments / process not found, 3 capture failed.
//
// Uses Windows' process-loopback capture (VAD\Process_Loopback), the same mechanism as
// Microsoft's ApplicationLoopback sample. Audio only passes through memory; nothing is saved.

using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;

namespace SpotifyChords.AudioCapture;

static class Program
{
    const int SampleRate = 48000;
    const int Channels = 2;

    static int Main(string[] args)
    {
        int? pid = null;
        string? processName = null;
        double seconds = 20;
        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--pid" when i + 1 < args.Length: pid = int.Parse(args[++i]); break;
                case "--process" when i + 1 < args.Length: processName = args[++i]; break;
                case "--seconds" when i + 1 < args.Length: seconds = double.Parse(args[++i], System.Globalization.CultureInfo.InvariantCulture); break;
                default: return Fail(2, $"unknown argument {args[i]}");
            }
        }
        if (pid == null && processName != null) pid = FindRootProcess(processName);
        if (pid == null) return Fail(2, processName != null ? $"process '{processName}' is not running" : "need --pid or --process");
        seconds = Math.Clamp(seconds, 1, 120);

        try
        {
            Capture(pid.Value, seconds);
            return 0;
        }
        catch (Exception e)
        {
            return Fail(3, $"capture failed: {e.Message}");
        }
    }

    static int Fail(int code, string msg)
    {
        Console.Error.WriteLine($"error {msg}");
        return code;
    }

    /// <summary>The top process of an app (e.g. Spotify's main window process); its tree includes the audio process.</summary>
    static int? FindRootProcess(string name)
    {
        var procs = Process.GetProcessesByName(name);
        var main = procs.FirstOrDefault(p => { try { return p.MainWindowHandle != IntPtr.Zero; } catch { return false; } });
        return (main ?? procs.OrderBy(p => { try { return p.StartTime; } catch { return DateTime.MaxValue; } }).FirstOrDefault())?.Id;
    }

    static void Capture(int pid, double seconds)
    {
        var client = ActivateProcessLoopback(pid);

        var format = new WaveFormatEx
        {
            wFormatTag = 1, // PCM
            nChannels = Channels,
            nSamplesPerSec = SampleRate,
            wBitsPerSample = 16,
            nBlockAlign = Channels * 2,
            nAvgBytesPerSec = SampleRate * Channels * 2,
            cbSize = 0,
        };
        IntPtr pFormat = Marshal.AllocHGlobal(Marshal.SizeOf<WaveFormatEx>());
        try
        {
            Marshal.StructureToPtr(format, pFormat, false);
            const uint LOOPBACK = 0x00020000, AUTOCONVERTPCM = 0x80000000, SRC_DEFAULT_QUALITY = 0x08000000;
            Check(client.Initialize(0 /* shared */, LOOPBACK | AUTOCONVERTPCM | SRC_DEFAULT_QUALITY, 2_000_000 /* 200 ms */, 0, pFormat, IntPtr.Zero), "Initialize");
        }
        finally { Marshal.FreeHGlobal(pFormat); }

        var iidCapture = typeof(IAudioCaptureClient).GUID;
        Check(client.GetService(ref iidCapture, out object svc), "GetService");
        var capture = (IAudioCaptureClient)svc;

        Console.Error.WriteLine($"rate {SampleRate}");
        using var stdout = Console.OpenStandardOutput();
        var totalFrames = (long)(seconds * SampleRate);
        long written = 0;
        float peak = 0;
        var outBuf = new byte[SampleRate * 4]; // up to 1 s of mono float per packet
        var sw = Stopwatch.StartNew();

        Check(client.Start(), "Start");
        try
        {
            // Stop after the requested amount of audio, or after seconds + 5 of wall time
            // (process loopback delivers nothing while the app is silent/paused).
            while (written < totalFrames && sw.Elapsed.TotalSeconds < seconds + 5)
            {
                Check(capture.GetNextPacketSize(out uint packet), "GetNextPacketSize");
                if (packet == 0) { Thread.Sleep(10); continue; }
                Check(capture.GetBuffer(out IntPtr data, out uint frames, out uint flags, out _, out _), "GetBuffer");
                int n = (int)Math.Min(frames, totalFrames - written);
                if (n * 4 > outBuf.Length) outBuf = new byte[n * 4];
                bool silent = (flags & 0x2) != 0; // AUDCLNT_BUFFERFLAGS_SILENT
                unsafe
                {
                    short* s = (short*)data;
                    fixed (byte* ob = outBuf)
                    {
                        float* o = (float*)ob;
                        for (int f = 0; f < n; f++)
                        {
                            float v = silent ? 0f : (s[f * 2] + s[f * 2 + 1]) / 65536f; // stereo -> mono
                            o[f] = v;
                            float a = Math.Abs(v);
                            if (a > peak) peak = a;
                        }
                    }
                }
                Check(capture.ReleaseBuffer(frames), "ReleaseBuffer");
                stdout.Write(outBuf, 0, n * 4);
                written += n;
            }
        }
        finally
        {
            client.Stop();
        }
        stdout.Flush();
        Console.Error.WriteLine(FormattableString.Invariant($"done frames={written} peak={peak:F3} seconds={sw.Elapsed.TotalSeconds:F1}"));
    }

    // ---- process-loopback activation ------------------------------------------

    static IAudioClient ActivateProcessLoopback(int pid)
    {
        var p = new AudioClientActivationParams
        {
            ActivationType = 1, // AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
            TargetProcessId = (uint)pid,
            ProcessLoopbackMode = 0, // PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
        };
        int paramSize = Marshal.SizeOf<AudioClientActivationParams>();
        IntPtr pParams = Marshal.AllocHGlobal(paramSize);
        IntPtr pVariant = Marshal.AllocHGlobal(Marshal.SizeOf<PropVariantBlob>());
        try
        {
            Marshal.StructureToPtr(p, pParams, false);
            Marshal.StructureToPtr(new PropVariantBlob { vt = 65 /* VT_BLOB */, cbSize = (uint)paramSize, pBlobData = pParams }, pVariant, false);
            var handler = new ActivationHandler();
            ActivateAudioInterfaceAsync(@"VAD\Process_Loopback", typeof(IAudioClient).GUID, pVariant, handler, out _);
            if (!handler.Done.WaitOne(TimeSpan.FromSeconds(5))) throw new TimeoutException("audio activation timed out");
            Check(handler.HResult, "ActivateAudioInterfaceAsync");
            return (IAudioClient)handler.Result!;
        }
        finally
        {
            Marshal.FreeHGlobal(pVariant);
            Marshal.FreeHGlobal(pParams);
        }
    }

    static void Check(int hr, string what)
    {
        if (hr < 0) throw new COMException($"{what} failed (0x{hr:X8})", hr);
    }

    [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
    static extern void ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
        IntPtr activationParams,
        IActivateAudioInterfaceCompletionHandler completionHandler,
        out IActivateAudioInterfaceAsyncOperation activationOperation);

    // Must be agile (free-threaded): the completion arrives on a system worker thread.
    sealed class ActivationHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        public readonly ManualResetEvent Done = new(false);
        public int HResult;
        public object? Result;

        public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation op)
        {
            op.GetActivateResult(out HResult, out Result);
            Done.Set();
        }
    }
}

// ---- native types ------------------------------------------------------------

[StructLayout(LayoutKind.Sequential)]
struct AudioClientActivationParams
{
    public int ActivationType;
    public uint TargetProcessId;
    public int ProcessLoopbackMode;
}

[StructLayout(LayoutKind.Explicit)]
struct PropVariantBlob // PROPVARIANT holding a BLOB (x64 layout)
{
    [FieldOffset(0)] public ushort vt;
    [FieldOffset(8)] public uint cbSize;
    [FieldOffset(16)] public IntPtr pBlobData;
}

[StructLayout(LayoutKind.Sequential, Pack = 2)]
struct WaveFormatEx
{
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
}

[ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IActivateAudioInterfaceCompletionHandler
{
    void ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation);
}

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IActivateAudioInterfaceAsyncOperation
{
    void GetActivateResult(out int activateResult, [MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
}

[ComImport, Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAgileObject { }

[ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioClient
{
    [PreserveSig] int Initialize(int shareMode, uint streamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr audioSessionGuid);
    [PreserveSig] int GetBufferSize(out uint bufferSize);
    [PreserveSig] int GetStreamLatency(out long latency);
    [PreserveSig] int GetCurrentPadding(out uint padding);
    [PreserveSig] int IsFormatSupported(int shareMode, IntPtr pFormat, out IntPtr closestMatch);
    [PreserveSig] int GetMixFormat(out IntPtr deviceFormat);
    [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
    [PreserveSig] int Start();
    [PreserveSig] int Stop();
    [PreserveSig] int Reset();
    [PreserveSig] int SetEventHandle(IntPtr eventHandle);
    [PreserveSig] int GetService(ref Guid interfaceId, [MarshalAs(UnmanagedType.IUnknown)] out object service);
}

[ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioCaptureClient
{
    [PreserveSig] int GetBuffer(out IntPtr data, out uint numFramesRead, out uint flags, out ulong devicePosition, out ulong qpcPosition);
    [PreserveSig] int ReleaseBuffer(uint numFramesRead);
    [PreserveSig] int GetNextPacketSize(out uint numFramesInNextPacket);
}
