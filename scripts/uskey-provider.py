"""
常驻 uskey provider —— 一次启动，后续通过 stdin/stdout 逐行收发。

协议：每行一个 JSON。
  输入: {"bus_info": "...", "busiid": "7800255"}
  输出: {"uskey": "...", "qimei36": "...", "rc": 504}

由 dsh-marvis-connect 的 uskey.ts 拉起并保持；进程退出后自动重启。
"""

import ctypes
import json
import os
import sys

dll_dir = sys.argv[1] if len(sys.argv) > 1 else ""
if not dll_dir or not os.path.isdir(dll_dir):
    print(json.dumps({"error": "bad dll dir"}), flush=True)
    sys.exit(1)

# WAL 清理不在这里做：实测本进程一加载 DLL 就持有数据库句柄，
# 同进程内 os.remove() 必然失败（另一个程序正在使用此文件）。
# 统一交给插件加载时的 trimQimeiWal()，那时 provider 还没起来。

os.add_dll_directory(dll_dir)
lib = ctypes.WinDLL(os.path.join(dll_dir, "beacon_wrapper.dll"))

lib.beacon_init.restype = ctypes.c_int
lib.beacon_init.argtypes = []
if lib.beacon_init() != 0:
    print(json.dumps({"error": "beacon_init failed"}), flush=True)
    sys.exit(1)

lib.beacon_get_qimei.restype = ctypes.c_int
lib.beacon_get_qimei.argtypes = [ctypes.c_char_p, ctypes.c_int]

fn = lib.beacon_get_uskey
fn.restype = ctypes.c_int
fn.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int]

# 启动时取一次 qimei36（设备常量，不会变）
qbuf = ctypes.create_string_buffer(64)
lib.beacon_get_qimei(qbuf, ctypes.c_int(64))
QIMEI = qbuf.value.decode()

print(json.dumps({"ready": True, "qimei36": QIMEI}), flush=True)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception:
        print(json.dumps({"error": "bad json"}), flush=True)
        continue

    busiid = str(req.get("busiid") or "7800255").encode()
    bus_info = str(req.get("bus_info") or "").encode()
    buf = ctypes.create_string_buffer(4096)
    rc = fn(busiid, bus_info, buf, ctypes.c_int(4096))
    print(json.dumps({"uskey": buf.value.decode(), "qimei36": QIMEI, "rc": rc}), flush=True)

try:
    lib.beacon_shutdown()
except Exception:
    pass
