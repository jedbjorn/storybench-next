"""Share identical ranges on Btrfs without writing or removing any file."""
import fcntl
import json
import os
import stat
import struct
import sys
from contextlib import contextmanager

# linux/fs.h: file_dedupe_range followed by one file_dedupe_range_info.
FIDEDUPERANGE = 0xC0189436
REQUEST = struct.Struct("=QQHHIqQQiI")


@contextmanager
def reviewed_file(item, access):
    parts = item["path"].split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError("Invalid path")
    directory = os.open(".", os.O_DIRECTORY)
    try:
        for part in parts[:-1]:
            child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        fd = os.open(parts[-1], access | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    finally:
        os.close(directory)
    try:
        info = os.fstat(fd)
        stamp = "/".join(map(str, (info.st_dev, info.st_ino, info.st_size,
                                   info.st_mtime_ns, info.st_ctime_ns, info.st_nlink)))
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or stamp != item["stamp"]:
            raise ValueError("File changed")
        yield fd, info.st_size
    finally:
        os.close(fd)


def share(source, target):
    with reviewed_file(source, os.O_RDONLY) as (src, size), reviewed_file(target, os.O_RDWR) as (dst, length):
        if length != size:
            return False
        offset = 0
        while offset < size:
            count = min(size - offset, 16 * 1024 * 1024)
            buf = bytearray(REQUEST.pack(offset, count, 1, 0, 0, dst, offset, 0, 0, 0))
            fcntl.ioctl(src, FIDEDUPERANGE, buf)
            done, status = REQUEST.unpack(buf)[7:9]
            if status or not done:
                return False
            offset += done
        return True


processed = skipped = 0
for group in json.load(sys.stdin):
    for copy in group[1:]:
        try:
            if share(group[0], copy):
                processed += 1
                continue
        except (OSError, ValueError):
            pass
        skipped += 1
print(json.dumps(dict(processed=processed, skipped=skipped)))
