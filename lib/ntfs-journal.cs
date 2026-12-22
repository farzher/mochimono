using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// Read-only, non-elevated NTFS access. Emit a fixed snapshot boundary followed
// by USN_RECORD_V2 records. A short/error exit invalidates the entire read.
public static class NtfsJournal {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
        uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle handle, uint code, byte[] input, int size,
        [Out] byte[] output, int capacity, out int count, IntPtr overlapped);

    public static void Read(string drive, string journal, long start) {
        using (var handle = CreateFile(@"\\.\" + drive, 0x20, 7, IntPtr.Zero, 3, 0, IntPtr.Zero))
        using (var output = new BinaryWriter(Console.OpenStandardOutput())) {
            var buffer = new byte[65536];
            int count;
            // FSCTL_QUERY_USN_JOURNAL
            if (handle.IsInvalid || !DeviceIoControl(handle, 0x900f4, null, 0, buffer, buffer.Length, out count, IntPtr.Zero) || count < 32)
                throw new IOException();
            ulong id = BitConverter.ToUInt64(buffer, 0);
            long end = BitConverter.ToInt64(buffer, 16);
            output.Write(id);
            output.Write(end);
            bool valid = id.ToString() == journal && start >= BitConverter.ToInt64(buffer, 8)
                && start >= BitConverter.ToInt64(buffer, 24) && start <= end;
            output.Write(valid);
            if (!valid) return;

            var request = new byte[48]; // READ_USN_JOURNAL_DATA_V1
            BitConverter.GetBytes(UInt32.MaxValue).CopyTo(request, 8);
            BitConverter.GetBytes(id).CopyTo(request, 32);
            request[40] = request[42] = 2;
            while (start < end) {
                BitConverter.GetBytes(start).CopyTo(request, 0);
                // FSCTL_READ_UNPRIVILEGED_USN_JOURNAL
                if (!DeviceIoControl(handle, 0x903ab, request, request.Length, buffer, buffer.Length, out count, IntPtr.Zero) || count < 8)
                    throw new IOException();
                long next = BitConverter.ToInt64(buffer, 0);
                if (next <= start) throw new IOException();
                output.Write(buffer, 8, count - 8);
                start = next;
            }
        }
    }
}
