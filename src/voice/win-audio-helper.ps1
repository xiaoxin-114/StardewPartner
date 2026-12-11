# Zero-compile Windows Host Audio + Global Hotkey + XInput Gamepad Helper
# Uses built-in winmm.dll (waveInOpen 16kHz PCM16 mono), user32.dll (GetAsyncKeyState),
# and xinput1_4.dll / xinput9_1_0.dll (XInputGetState). Works even when Stardew Valley is fullscreen!
param(
  [string]$Hotkey = "RightAlt",
  [string]$GamepadButton = "R3",
  [int]$CaptureAudio = 1
)

$ErrorActionPreference = "Stop"

$csharp = @"
using System;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class StardewWinHelper
{
    // ---- Global Keyboard (user32.dll) ----
    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    // ---- Global XInput Gamepad ----
    [StructLayout(LayoutKind.Sequential)]
    private struct XINPUT_GAMEPAD
    {
        public ushort wButtons;
        public byte bLeftTrigger;
        public byte bRightTrigger;
        public short sThumbLX;
        public short sThumbLY;
        public short sThumbRX;
        public short sThumbRY;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct XINPUT_STATE
    {
        public uint dwPacketNumber;
        public XINPUT_GAMEPAD Gamepad;
    }

    [DllImport("xinput1_4.dll", EntryPoint = "XInputGetState")]
    private static extern uint XInputGetState14(uint dwUserIndex, out XINPUT_STATE pState);

    [DllImport("xinput9_1_0.dll", EntryPoint = "XInputGetState")]
    private static extern uint XInputGetState910(uint dwUserIndex, out XINPUT_STATE pState);

    private static bool TryGetGamepad(uint idx, out XINPUT_STATE state)
    {
        try { return XInputGetState14(idx, out state) == 0; }
        catch (DllNotFoundException)
        {
            try { return XInputGetState910(idx, out state) == 0; }
            catch { state = default(XINPUT_STATE); return false; }
        }
        catch { state = default(XINPUT_STATE); return false; }
    }

    // ---- Built-in Windows Microphone Capture (winmm.dll) ----
    private const int CALLBACK_FUNCTION = 0x00030000;
    private const int WIM_DATA = 0x3C0;
    private const uint WAVE_MAPPER = 0xFFFFFFFF;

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

    private delegate void WaveInProc(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

    [DllImport("winmm.dll")]
    private static extern uint waveInOpen(out IntPtr phwi, uint uDeviceID, ref WAVEFORMATEX pwfx, WaveInProc dwCallback, IntPtr dwInstance, uint fdwOpen);
    [DllImport("winmm.dll")]
    private static extern uint waveInPrepareHeader(IntPtr hwi, IntPtr pwh, uint cbwh);
    [DllImport("winmm.dll")]
    private static extern uint waveInAddBuffer(IntPtr hwi, IntPtr pwh, uint cbwh);
    [DllImport("winmm.dll")]
    private static extern uint waveInStart(IntPtr hwi);
    [DllImport("winmm.dll")]
    private static extern uint waveInStop(IntPtr hwi);
    [DllImport("winmm.dll")]
    private static extern uint waveInReset(IntPtr hwi);
    [DllImport("winmm.dll")]
    private static extern uint waveInClose(IntPtr hwi);

    private static int ResolveVirtualKey(string name)
    {
        switch ((name ?? "").Trim().ToLowerInvariant())
        {
            case "rightalt": case "ralt": return 0xA5;
            case "leftalt": case "lalt": return 0xA4;
            case "rightctrl": case "rctrl": return 0xA3;
            case "leftctrl": case "lctrl": return 0xA2;
            case "capslock": return 0x14;
            case "f8": return 0x77;
            case "f9": return 0x78;
            case "f10": return 0x79;
            case "f12": return 0x7B;
            case "mouse4": case "xbutton1": return 0x05;
            case "mouse5": case "xbutton2": return 0x06;
            case "none": case "": return 0;
            default: return 0xA5;
        }
    }

    private static ushort ResolveGamepadMask(string name)
    {
        switch ((name ?? "").Trim().ToLowerInvariant())
        {
            case "r3": case "rightthumb": return 0x0080;
            case "l3": case "leftthumb": return 0x0040;
            case "select": case "back": return 0x0020;
            case "start": return 0x0010;
            case "lb": case "leftshoulder": return 0x0100;
            case "rb": case "rightshoulder": return 0x0200;
            case "none": case "": return 0;
            default: return 0x0080;
        }
    }

    private static readonly ConcurrentQueue<byte[]> AudioQueue = new ConcurrentQueue<byte[]>();
    private static readonly ConcurrentQueue<IntPtr> ReuseQueue = new ConcurrentQueue<IntPtr>();
    private static WaveInProc _waveCallback;

    public static void Run(string hotkeyName, string gamepadName, bool captureAudio)
    {
        int vk = ResolveVirtualKey(hotkeyName);
        ushort padMask = ResolveGamepadMask(gamepadName);
        IntPtr hWaveIn = IntPtr.Zero;
        IntPtr[] hdrPtrs = null;
        IntPtr[] dataPtrs = null;
        bool micActive = false;

        if (captureAudio)
        {
            try
            {
                WAVEFORMATEX fmt = new WAVEFORMATEX
                {
                    wFormatTag = 1,
                    nChannels = 1,
                    nSamplesPerSec = 16000,
                    wBitsPerSample = 16,
                    nBlockAlign = 2,
                    nAvgBytesPerSec = 32000,
                    cbSize = 0
                };
                int chunkBytes = 3200; // 100ms @ 16kHz 16-bit mono
                int bufCount = 6;
                _waveCallback = (hwi, uMsg, dwInst, p1, p2) =>
                {
                    if (uMsg == WIM_DATA && p1 != IntPtr.Zero)
                    {
                        WAVEHDR h = (WAVEHDR)Marshal.PtrToStructure(p1, typeof(WAVEHDR));
                        if (h.dwBytesRecorded > 0)
                        {
                            byte[] copy = new byte[h.dwBytesRecorded];
                            Marshal.Copy(h.lpData, copy, 0, (int)h.dwBytesRecorded);
                            if (AudioQueue.Count < 60) AudioQueue.Enqueue(copy);
                        }
                        ReuseQueue.Enqueue(p1);
                    }
                };
                uint rc = waveInOpen(out hWaveIn, WAVE_MAPPER, ref fmt, _waveCallback, IntPtr.Zero, CALLBACK_FUNCTION);
                if (rc == 0)
                {
                    hdrPtrs = new IntPtr[bufCount];
                    dataPtrs = new IntPtr[bufCount];
                    uint hdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
                    for (int i = 0; i < bufCount; i++)
                    {
                        dataPtrs[i] = Marshal.AllocHGlobal(chunkBytes);
                        hdrPtrs[i] = Marshal.AllocHGlobal((int)hdrSize);
                        WAVEHDR hdr = new WAVEHDR { lpData = dataPtrs[i], dwBufferLength = (uint)chunkBytes };
                        Marshal.StructureToPtr(hdr, hdrPtrs[i], false);
                        waveInPrepareHeader(hWaveIn, hdrPtrs[i], hdrSize);
                        waveInAddBuffer(hWaveIn, hdrPtrs[i], hdrSize);
                    }
                    if (waveInStart(hWaveIn) == 0) micActive = true;
                }
            }
            catch
            {
                micActive = false;
            }
        }

        Console.Out.WriteLine("{\"type\":\"ready\",\"mic\":" + (micActive ? "true" : "false") + ",\"vk\":" + vk + ",\"padMask\":" + padMask + "}");
        Console.Out.Flush();

        bool lastKey = false;
        bool lastPad = false;

        try
        {
            while (true)
            {
                if (vk != 0)
                {
                    bool down = (GetAsyncKeyState(vk) & 0x8000) != 0;
                    if (down != lastKey)
                    {
                        lastKey = down;
                        Console.Out.WriteLine("{\"type\":\"ptt\",\"source\":\"hotkey\",\"pressed\":" + (down ? "true" : "false") + "}");
                        Console.Out.Flush();
                    }
                }
                if (padMask != 0)
                {
                    bool padDown = false;
                    for (uint i = 0; i < 4; i++)
                    {
                        XINPUT_STATE st;
                        if (TryGetGamepad(i, out st) && (st.Gamepad.wButtons & padMask) != 0)
                        {
                            padDown = true;
                            break;
                        }
                    }
                    if (padDown != lastPad)
                    {
                        lastPad = padDown;
                        Console.Out.WriteLine("{\"type\":\"ptt\",\"source\":\"gamepad\",\"pressed\":" + (padDown ? "true" : "false") + "}");
                        Console.Out.Flush();
                    }
                }
                IntPtr reusePtr;
                uint reuseHdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
                while (hWaveIn != IntPtr.Zero && ReuseQueue.TryDequeue(out reusePtr))
                {
                    waveInAddBuffer(hWaveIn, reusePtr, reuseHdrSize);
                }
                byte[] pcm;
                while (AudioQueue.TryDequeue(out pcm))
                {
                    Console.Out.WriteLine("{\"type\":\"audio\",\"pcm\":\"" + Convert.ToBase64String(pcm) + "\"}");
                }
                Console.Out.Flush();
                Thread.Sleep(30);
            }
        }
        finally
        {
            if (hWaveIn != IntPtr.Zero)
            {
                try { waveInStop(hWaveIn); waveInReset(hWaveIn); waveInClose(hWaveIn); } catch { }
            }
            if (hdrPtrs != null) foreach (var p in hdrPtrs) if (p != IntPtr.Zero) Marshal.FreeHGlobal(p);
            if (dataPtrs != null) foreach (var p in dataPtrs) if (p != IntPtr.Zero) Marshal.FreeHGlobal(p);
        }
    }
}
"@

Add-Type -TypeDefinition $csharp -Language CSharp
[StardewWinHelper]::Run($Hotkey, $GamepadButton, ($CaptureAudio -ne 0))
