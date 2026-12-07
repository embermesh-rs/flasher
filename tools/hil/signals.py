# Coprocess for the shim: sets DTR/RTS on a tty that the parent already holds open.
# Reads lines "<dtr> <rts>" (each 0, 1 or -) on stdin and answers "ok" or "err <msg>" per line.
# It exists because the serialport binding's set() always issues a break ioctl, which this
# CDC-ACM device must not get. Modem-line state belongs to the tty, not the fd, so a second
# descriptor can change it; opening a tty that is already open does not toggle DTR.
import fcntl
import os
import struct
import sys

TIOCMBIS = 0x5416
TIOCMBIC = 0x5417
TIOCM_DTR = 0x002
TIOCM_RTS = 0x004

fd = os.open(sys.argv[1], os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
print("ready", flush=True)
for line in sys.stdin:
    try:
        dtr, rts = line.split()
        for flag, v in ((TIOCM_DTR, dtr), (TIOCM_RTS, rts)):
            if v == "-":
                continue
            fcntl.ioctl(fd, TIOCMBIS if v == "1" else TIOCMBIC, struct.pack("I", flag))
        print("ok", flush=True)
    except Exception as e:  # noqa: BLE001
        print("err " + str(e), flush=True)
os.close(fd)
