import json, os, subprocess, sys, zipfile, tempfile
from nordicsemi.dfu import crc16
from nordicsemi.dfu.dfu_transport_serial import HciPacket
from nordicsemi.dfu.util import slip_encode_esc_chars
def lat(b): return "".join(chr(x) for x in b)
out = {}
inputs = [b"", b"123456789", bytes([0xC0,0xDB,0xDC,0xDD,0x00,0xFF]), bytes(range(256))*2]
out["crc"] = [{"in": b.hex(), "crc": crc16.calc_crc16(b, crc=0xffff)} for b in inputs]
out["slip"] = [{"in": b.hex(), "out": slip_encode_esc_chars(lat(b)).encode("latin1").hex()} for b in inputs]
HciPacket.sequence_number = 0
payloads = [b"\x03\x00\x00\x00\x04\x00\x00\x00"+bytes(8)+b"\x10\x20\x00\x00", bytes([0xC0,0xDB])*40, bytes(range(256))*2, b"\x05\x00\x00\x00"]
pk = []
for p in payloads*3:
    h = HciPacket(lat(p))
    pk.append({"payload": p.hex(), "frame": bytes(h.data).hex()})
out["hci"] = pk
# genpkg
d = tempfile.mkdtemp(dir=sys.argv[1])
binp = os.path.join(d, "app.bin")
import random
random.seed(7)
b = bytes(random.randrange(256) for _ in range(1000))
open(binp,"wb").write(b)
cases = []
for sd, extra in [([0xB6], []), ([0xB6,0xAA], []), ([], []), ([0xB6], ["--application-version","0x01020304"])]:
    z = os.path.join(d, "o%d.zip" % len(cases))
    cmd = [sys.executable, "-m", "nordicsemi", "dfu", "genpkg", "--application", binp, "--dev-type", "0x0052", z]
    if sd:
        cmd += ["--sd-req", ",".join(hex(s) for s in sd)]
    else:
        cmd += ["--sd-req", "0xFFFE"] if False else []
    cmd += extra
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode: print(cmd, r.stdout, r.stderr); continue
    zf = zipfile.ZipFile(z)
    dat = [n for n in zf.namelist() if n.endswith(".dat")][0]
    cases.append({"sdReq": sd, "args": extra, "dat": zf.read(dat).hex(), "manifest": zf.read("manifest.json").decode()})
out["genpkg"] = {"bin": b.hex(), "cases": cases}
json.dump(out, open(sys.argv[2], "w"), indent=1)
