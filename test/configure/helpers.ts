import { SerialSession, type DeviceLine, type SessionTimes } from "../../src/configure/session";
import { SimNode, SimPort, type SimOptions } from "../../src/configure/sim";
import type { SerialLike } from "../../src/transport/serial";

/** The list of ports the browser would give, with its connect events. */
export class FakePorts extends EventTarget {
  readonly ports: SimPort[] = [];

  plug(p: SimPort): SimPort {
    this.ports.push(p);
    p.addEventListener("connect", () => this.dispatchEvent(new Event("connect")));
    p.addEventListener("disconnect", () => this.dispatchEvent(new Event("disconnect")));
    return p;
  }
  getPorts(): Promise<SerialPort[]> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- the stand-in has every member of SerialPort
    return Promise.resolve(this.ports.filter((p) => p.present));
  }
}

const QUICK: SessionTimes = { settleMs: 1, returnMs: 1500, leaveMs: 150, replyMs: 120 };

export interface Bench {
  node: SimNode;
  port: SimPort;
  ports: FakePorts;
  session: SerialSession;
  lines: DeviceLine[];
  states: string[];
}

export function bench(
  node: SimNode | string = "repeater",
  sim: SimOptions = {},
  times: Partial<SessionTimes> = {},
): Bench {
  const n = typeof node === "string" ? new SimNode(node) : node;
  const ports = new FakePorts();
  const port = ports.plug(
    new SimPort(n, { replyMs: 1, rebootMs: 10, awayMs: 30, logMs: 0, ...sim }),
  );
  const serial: SerialLike = ports;
  const session = new SerialSession(serial, { ...QUICK, ...times });
  const lines: DeviceLine[] = [];
  const states: string[] = [];
  session.listen({ line: (l) => lines.push(l), state: (s) => states.push(s) });
  return { node: n, port, ports, session, lines, states };
}

/** A bench with the port already open. */
export async function opened(...args: Parameters<typeof bench>): Promise<Bench> {
  const b = bench(...args);
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- see above
  await b.session.open(b.port, 115200);
  return b;
}
