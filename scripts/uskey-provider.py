"""
常驻 uskey provider —— 一次启动，后续通过 stdin/stdout 逐行收发。

协议：每行一个 JSON。
  输入: {"bus_info": "...", "busiid": "7800255"}
  输出: {"uskey": "...", "qimei36": "...", "rc": 504}

由 dsh-marvis-connect 的 uskey.ts 拉起并保持；进程退出后自动重启。
"""

import ctypes
import glob
import json
import os
import sys

dll_dir = sys.argv[1] if len(sys.argv) > 1 else ""
if not dll_dir or not os.path.isdir(dll_dir):
    print(json.dumps({"error": "bad dll dir"}), flush=True)
    sys.exit(1)


def trim_wal() -> None:
    """
    清掉 Qimei SDK 的 SQLite 预写日志（WAL）。

    为什么需要（2026-11-18 实测）：
      beacon_init 每启动一次就往 `%APPDATA%\\Tencent\\Marvis\\db\\bc_*.db-wal`
      追加一条 `bugreport_app_launch` 事件。只要本进程还持有数据库句柄，
      WAL 就不会被 checkpoint 回主库，文件一直涨（实测 245 条 / 1.7MB）。

    ⚠ 这条路径**不可靠**：插件关闭时会先 end stdin 等本进程自己退，但
       Windows 上 beacon_shutdown 之后句柄有时仍被释放不掉，退出瞬间删不掉。
       真正兜底的是 Node 侧 `uskey.ts` 的 `trimQimeiWal()`（进程退干净后再删）。
       这里保留，覆盖「本进程被正常 EOF 关闭」这个最常见情况。

    ⚠ 安全性：设备指纹（qimei36）与 guid 存在**主库** `bc_*.db` 里，
       WAL 只是还没合并的上报事件。删 WAL 不会改变设备身份 —— 实测删前删后
       `beacon_get_qimei()` 返回同一个值。

    失败一律忽略：这点磁盘不值得让插件起不来。
    """
    appdata = os.environ.get("APPDATA")
    if not appdata:
        return
    pattern = os.path.join(appdata, "Tencent", "Marvis", "db", "bc_*.db-wal")
    for path in glob.glob(pattern):
        try:
            os.remove(path)
        except OSError:
            # 被占用（本进程或别的进程还开着）：跳过
            pass


trim_wal()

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

# shutdown 之后再删：此时句柄已释放，WAL 才删得掉
trim_wal()
