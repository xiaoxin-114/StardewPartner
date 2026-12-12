# Persistent Zero-Compile Windows Audio Playback Helper (Phase 4 / v0.6.0)
# - Real-time PCM streaming via built-in winmm.dll (waveOutOpen/waveOutWrite/waveOutReset)
# - Warm MP3/WAV file playback via PresentationCore MediaPlayer / System.Media.SoundPlayer
#   (eliminates ~0.8-1.2s PowerShell cold-start gap between consecutive sentences!)
# - Instant <15ms barge-in stop via STOP command on stdin

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName PresentationCore

$csharp = @"
using System;
using System.Collections.Concurrent;
using System.IO;
using System.Media;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Media;

public static class StardewWinPlayer
{
    private const uint WAVE_MAPPER = 0xFFFFFFFF;
    private const uint CALLBACK_FUNCTION = 0x00030000;
    private const uint WOM_DONE = 0x3BD;

    [StructLayout(LayoutKind.Sequential)]
    private struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WAVEHDR
    {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public uint dwLoops;
        public IntPtr lpNext;
        public IntPtr reserved;
    }

    private delegate void WaveOutProc(IntPtr hwo, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

    [DllImport("winmm.dll")]
    private static extern uint waveOutOpen(out IntPtr phwo, uint uDeviceID, ref WAVEFORMATEX pwfx, WaveOutProc dwCallback, IntPtr dwInstance, uint fdwOpen);
    [DllImport("winmm.dll")]
    private static extern uint waveOutPrepareHeader(IntPtr hwo, IntPtr pwh, uint cbwh);
    [DllImport("winmm.dll")]
    private static extern uint waveOutUnprepareHeader(IntPtr hwo, IntPtr pwh, uint cbwh);
    [DllImport("winmm.dll")]
    private static extern uint waveOutWrite(IntPtr hwo, IntPtr pwh, uint cbwh);
    [DllImport("winmm.dll")]
    private static extern uint waveOutReset(IntPtr hwo);
    [DllImport("winmm.dll")]
    private static extern uint waveOutClose(IntPtr hwo);

    private static readonly object _waveLock = new object();
    private static readonly ConcurrentQueue<IntPtr> _doneHeaders = new ConcurrentQueue<IntPtr>();
    private static WaveOutProc _waveCallback;
    private static IntPtr _hWaveOut = IntPtr.Zero;
    private static int _curSampleRate = 0;
    private static int _curChannels = 0;
    private static int _curBits = 0;
    private static int _pendingBuffers = 0;
    private static string _activeStreamId = "";
    private static bool _streamEnded = false;
    private static volatile bool _stopRequested = false;
    private static volatile bool _running = true;

    private static SoundPlayer _activeSoundPlayer = null;
    private static MediaPlayer _activeMediaPlayer = null;
    private static readonly object _fileLock = new object();

    private static void EmitJson(string json)
    {
        lock (Console.Out)
        {
            Console.Out.WriteLine(json);
            Console.Out.Flush();
        }
    }

    private static string EscapeJson(string s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " ");
    }

    private static void DrainDoneHeaders()
    {
        uint hdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
        IntPtr pHdr;
        while (_doneHeaders.TryDequeue(out pHdr))
        {
            try
            {
                WAVEHDR h = (WAVEHDR)Marshal.PtrToStructure(pHdr, typeof(WAVEHDR));
                lock (_waveLock)
                {
                    if (_hWaveOut != IntPtr.Zero)
                    {
                        waveOutUnprepareHeader(_hWaveOut, pHdr, hdrSize);
                    }
                }
                if (h.lpData != IntPtr.Zero) Marshal.FreeHGlobal(h.lpData);
                Marshal.FreeHGlobal(pHdr);
            }
            catch { }
        }
    }

    private static void CloseWaveOutLocked()
    {
        if (_hWaveOut != IntPtr.Zero)
        {
            try { waveOutReset(_hWaveOut); } catch { }
            DrainDoneHeaders();
            try { waveOutClose(_hWaveOut); } catch { }
            _hWaveOut = IntPtr.Zero;
            _curSampleRate = 0;
            _curChannels = 0;
            _curBits = 0;
        }
        Interlocked.Exchange(ref _pendingBuffers, 0);
    }

    private static void EnsureWaveOut(int sampleRate, int channels, int bits)
    {
        lock (_waveLock)
        {
            if (_hWaveOut != IntPtr.Zero && _curSampleRate == sampleRate && _curChannels == channels && _curBits == bits)
            {
                return;
            }
            CloseWaveOutLocked();
            _waveCallback = (hwo, uMsg, dwInst, p1, p2) =>
            {
                if (uMsg == WOM_DONE && p1 != IntPtr.Zero)
                {
                    _doneHeaders.Enqueue(p1);
                    Interlocked.Decrement(ref _pendingBuffers);
                }
            };
            ushort blockAlign = (ushort)(channels * (bits / 8));
            WAVEFORMATEX fmt = new WAVEFORMATEX
            {
                wFormatTag = 1,
                nChannels = (ushort)channels,
                nSamplesPerSec = (uint)sampleRate,
                wBitsPerSample = (ushort)bits,
                nBlockAlign = blockAlign,
                nAvgBytesPerSec = (uint)(sampleRate * blockAlign),
                cbSize = 0
            };
            uint rc = waveOutOpen(out _hWaveOut, WAVE_MAPPER, ref fmt, _waveCallback, IntPtr.Zero, CALLBACK_FUNCTION);
            if (rc != 0)
            {
                _hWaveOut = IntPtr.Zero;
                throw new Exception("waveOutOpen failed rc=" + rc);
            }
            _curSampleRate = sampleRate;
            _curChannels = channels;
            _curBits = bits;
        }
    }

    private static void WritePcmChunk(string id, byte[] pcm)
    {
        if (pcm == null || pcm.Length == 0) return;
        DrainDoneHeaders();
        uint hdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
        IntPtr pData = Marshal.AllocHGlobal(pcm.Length);
        Marshal.Copy(pcm, 0, pData, pcm.Length);
        IntPtr pHdr = Marshal.AllocHGlobal((int)hdrSize);
        WAVEHDR hdr = new WAVEHDR
        {
            lpData = pData,
            dwBufferLength = (uint)pcm.Length,
            dwFlags = 0,
            dwLoops = 0
        };
        Marshal.StructureToPtr(hdr, pHdr, false);

        lock (_waveLock)
        {
            if (_hWaveOut == IntPtr.Zero || _activeStreamId != id)
            {
                Marshal.FreeHGlobal(pData);
                Marshal.FreeHGlobal(pHdr);
                return;
            }
            uint prep = waveOutPrepareHeader(_hWaveOut, pHdr, hdrSize);
            if (prep != 0)
            {
                Marshal.FreeHGlobal(pData);
                Marshal.FreeHGlobal(pHdr);
                throw new Exception("waveOutPrepareHeader failed rc=" + prep);
            }
            Interlocked.Increment(ref _pendingBuffers);
            uint wr = waveOutWrite(_hWaveOut, pHdr, hdrSize);
            if (wr != 0)
            {
                Interlocked.Decrement(ref _pendingBuffers);
                waveOutUnprepareHeader(_hWaveOut, pHdr, hdrSize);
                Marshal.FreeHGlobal(pData);
                Marshal.FreeHGlobal(pHdr);
                throw new Exception("waveOutWrite failed rc=" + wr);
            }
        }
    }

    private static void StopAll()
    {
        _stopRequested = true;
        string prevId = _activeStreamId;
        _activeStreamId = "";
        _streamEnded = false;
        lock (_waveLock)
        {
            if (_hWaveOut != IntPtr.Zero)
            {
                try { waveOutReset(_hWaveOut); } catch { }
            }
        }
        DrainDoneHeaders();
        Interlocked.Exchange(ref _pendingBuffers, 0);
        lock (_fileLock)
        {
            try { if (_activeSoundPlayer != null) _activeSoundPlayer.Stop(); } catch { }
            try { if (_activeMediaPlayer != null) { _activeMediaPlayer.Stop(); _activeMediaPlayer.Close(); } } catch { }
        }
        if (!string.IsNullOrEmpty(prevId))
        {
            EmitJson("{\"type\":\"done\",\"id\":\"" + EscapeJson(prevId) + "\",\"aborted\":true}");
        }
    }

    private static void PlayFileSync(string id, string format, string filePath)
    {
        _stopRequested = false;
        try
        {
            if (!File.Exists(filePath))
            {
                EmitJson("{\"type\":\"error\",\"id\":\"" + EscapeJson(id) + "\",\"message\":\"Audio file missing\"}");
                return;
            }
            if (string.Equals(format, "wav", StringComparison.OrdinalIgnoreCase))
            {
                SoundPlayer sp = new SoundPlayer(filePath);
                lock (_fileLock) { _activeSoundPlayer = sp; }
                try
                {
                    sp.PlaySync();
                }
                finally
                {
                    lock (_fileLock) { if (_activeSoundPlayer == sp) _activeSoundPlayer = null; }
                    sp.Dispose();
                }
            }
            else
            {
                MediaPlayer mp = new MediaPlayer();
                lock (_fileLock) { _activeMediaPlayer = mp; }
                try
                {
                    mp.Open(new Uri(filePath));
                    mp.Play();
                    int waited = 0;
                    while (!_stopRequested && !mp.NaturalDuration.HasTimeSpan && waited < 60)
                    {
                        Thread.Sleep(40);
                        waited++;
                    }
                    if (!_stopRequested && mp.NaturalDuration.HasTimeSpan)
                    {
                        double durMs = mp.NaturalDuration.TimeSpan.TotalMilliseconds;
                        int elapsed = 0;
                        while (!_stopRequested && elapsed < (int)(durMs + 120))
                        {
                            Thread.Sleep(40);
                            elapsed += 40;
                            if (mp.Position.TotalMilliseconds >= (durMs - 25) && elapsed > 120) break;
                        }
                    }
                    else if (!_stopRequested)
                    {
                        Thread.Sleep(1500);
                    }
                }
                finally
                {
                    lock (_fileLock) { if (_activeMediaPlayer == mp) _activeMediaPlayer = null; }
                    try { mp.Stop(); mp.Close(); } catch { }
                }
            }
            EmitJson("{\"type\":\"done\",\"id\":\"" + EscapeJson(id) + "\",\"aborted\":" + (_stopRequested ? "true" : "false") + "}");
        }
        catch (Exception ex)
        {
            EmitJson("{\"type\":\"error\",\"id\":\"" + EscapeJson(id) + "\",\"message\":\"" + EscapeJson(ex.Message) + "\"}");
        }
    }

    public static void Run()
    {
        // Background cleanup + stream completion watcher thread
        Thread watcher = new Thread(() =>
        {
            while (_running)
            {
                DrainDoneHeaders();
                if (_streamEnded && !string.IsNullOrEmpty(_activeStreamId) && Volatile.Read(ref _pendingBuffers) <= 0)
                {
                    string finishedId = _activeStreamId;
                    _activeStreamId = "";
                    _streamEnded = false;
                    EmitJson("{\"type\":\"done\",\"id\":\"" + EscapeJson(finishedId) + "\",\"aborted\":false}");
                }
                Thread.Sleep(25);
            }
        });
        watcher.IsBackground = true;
        watcher.Start();

        EmitJson("{\"type\":\"ready\"}");

        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            string[] parts = line.Split(new[] { '|' }, 5);
            string cmd = parts[0];

            if (cmd == "QUIT")
            {
                break;
            }
            if (cmd == "STOP")
            {
                StopAll();
                continue;
            }
            if (cmd == "PCM_START" && parts.Length >= 5)
            {
                string id = parts[1];
                int sr = int.Parse(parts[2]);
                int ch = int.Parse(parts[3]);
                int bits = int.Parse(parts[4]);
                try
                {
                    _stopRequested = false;
                    _streamEnded = false;
                    _activeStreamId = id;
                    EnsureWaveOut(sr, ch, bits);
                }
                catch (Exception ex)
                {
                    _activeStreamId = "";
                    EmitJson("{\"type\":\"error\",\"id\":\"" + EscapeJson(id) + "\",\"message\":\"" + EscapeJson(ex.Message) + "\"}");
                }
                continue;
            }
            if (cmd == "PCM_CHUNK" && parts.Length >= 3)
            {
                string id = parts[1];
                if (_activeStreamId != id || _stopRequested) continue;
                try
                {
                    byte[] pcm = Convert.FromBase64String(parts[2]);
                    WritePcmChunk(id, pcm);
                }
                catch (Exception ex)
                {
                    EmitJson("{\"type\":\"error\",\"id\":\"" + EscapeJson(id) + "\",\"message\":\"" + EscapeJson(ex.Message) + "\"}");
                }
                continue;
            }
            if (cmd == "PCM_END" && parts.Length >= 2)
            {
                string id = parts[1];
                if (_activeStreamId == id)
                {
                    _streamEnded = true;
                }
                continue;
            }
            if (cmd == "PLAY_FILE" && parts.Length >= 4)
            {
                string id = parts[1];
                string fmt = parts[2];
                string filePath = parts[3];
                Thread playThread = new Thread(() => PlayFileSync(id, fmt, filePath));
                playThread.SetApartmentState(ApartmentState.STA);
                playThread.IsBackground = true;
                playThread.Start();
                continue;
            }
        }

        _running = false;
        StopAll();
        lock (_waveLock) { CloseWaveOutLocked(); }
    }
}
"@

Add-Type -TypeDefinition $csharp -Language CSharp -ReferencedAssemblies PresentationCore, WindowsBase
[StardewWinPlayer]::Run()
