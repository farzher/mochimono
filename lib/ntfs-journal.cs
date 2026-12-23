using System;
using System.IO;
using System.Collections.Generic;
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
        var parents = new HashSet<ulong>();
        using (var input = new BinaryReader(Console.OpenStandardInput())) {
            int count = input.ReadInt32();
            for (int i = 0; i < count; i++) parents.Add(input.ReadUInt64());
        }
        using (var handle = CreateFile(@"\\.\" + drive, 0x20, 7, IntPtr.Zero, 3, 0, IntPtr.Zero))
        using (var output = new BinaryWriter(Console.OpenStandardOutput())) {
            var buffer = new byte[65536];
            int count;
            // FSCTL_QUERY_USN_JOURNAL
            if (handle.IsInvalid) throw new IOException("Volume open error " + Marshal.GetLastWin32Error());
            if (!DeviceIoControl(handle, 0x900f4, null, 0, buffer, buffer.Length, out count, IntPtr.Zero))
                throw new IOException("Journal query error " + Marshal.GetLastWin32Error());
            if (count < 32) throw new IOException("Short journal header");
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
                if (!DeviceIoControl(handle, 0x903ab, request, request.Length, buffer, buffer.Length, out count, IntPtr.Zero))
                    throw new IOException("Journal read error " + Marshal.GetLastWin32Error());
                if (count < 8) throw new IOException("Short journal read");
                long next = BitConverter.ToInt64(buffer, 0);
                if (next <= start) throw new IOException();
                // A new or moved subtree is discovered through its known parent.
                for (int offset = 8; offset < count; ) {
                    if (count - offset < 60 || BitConverter.ToUInt16(buffer, offset + 4) != 2)
                        throw new IOException();
                    int length = BitConverter.ToInt32(buffer, offset);
                    if (length < 60 || length > count - offset) throw new IOException();
                    if (BitConverter.ToInt64(buffer, offset + 24) >= end) break;
                    if (parents.Contains(BitConverter.ToUInt64(buffer, offset + 16)))
                        output.Write(buffer, offset, length);
                    offset += length;
                }
                start = next;
            }
        }
    }
}
