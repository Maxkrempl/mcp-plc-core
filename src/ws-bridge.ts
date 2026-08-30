/**
 * WebSocket Bridge — connects dashboard to PLC via MCP adapters.
 *
 * Usage:
 *   PLC_HOST=192.168.1.100 npm run ws              # real PLC
 *   npm run ws                                       # simulator mode
 *   PLC_HOST=192.168.1.100 PLC_ADAPTER=s7 npm run ws  # explicit adapter
 *
 * Dashboard connects to ws://localhost:8765
 */

import { WebSocketServer, WebSocket } from "ws";
import { PLCAdapter, SensorData, AlarmData, StatusData, SetpointData, OutputData } from "./adapter.js";

// ─── Config ───
const PORT = parseInt(process.env.WS_PORT || "8765");
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL || "2000"); // ms
const PLC_HOST = process.env.PLC_HOST || "";
const PLC_PORT = parseInt(process.env.PLC_PORT || "102");
const PLC_SLOT = parseInt(process.env.PLC_SLOT || "1");
const ADAPTER_TYPE = process.env.PLC_ADAPTER || (PLC_HOST ? "s7" : "simulator");

// ─── Simulator Adapter ───
class SimulatorAdapter implements PLCAdapter {
  readonly name = "Simulator";
  readonly protocol = "simulator";
  private connected = false;
  private tick = 0;

  async connect() { this.connected = true; }
  async disconnect() { this.connected = false; }
  isConnected() { return this.connected; }

  async readSensors(): Promise<SensorData> {
    this.tick++;
    // Realistic fluctuating values
    return {
      temperature: 65 + Math.sin(this.tick * 0.1) * 15 + (Math.random() - 0.5) * 3,
      pressure: 4.5 + Math.sin(this.tick * 0.07) * 1.5 + (Math.random() - 0.5) * 0.3,
      motorSpeed: 1800 + Math.sin(this.tick * 0.05) * 400 + (Math.random() - 0.5) * 50,
      production: Math.floor(this.tick * 0.3) % 1000,
    };
  }

  async readAlarms(): Promise<AlarmData> {
    const temp = 65 + Math.sin(this.tick * 0.1) * 15;
    const active = [];
    if (temp > 78) active.push({
      code: "TEMP_HIGH",
      description: "Visoka temperatura",
      priority: "WARNING" as const,
    });
    return { active, count: active.length };
  }

  async readStatus(): Promise<StatusData> {
    return { status: "running" };
  }

  async readSetpoints(): Promise<SetpointData> {
    return { temperature: 70, pressure: 5.0, speed: 2000 };
  }

  async readOutputs(): Promise<OutputData> {
    return { green: true, yellow: false, red: false };
  }
}

// ─── Create Adapter ───
async function createAdapter(): Promise<PLCAdapter> {
  if (ADAPTER_TYPE === "simulator" || !PLC_HOST) {
    console.log("🎮 Using simulator adapter (no PLC_HOST set)");
    return new SimulatorAdapter();
  }

  if (ADAPTER_TYPE === "s7") {
    const { S7Adapter } = await import("./adapters/s7.js");
    console.log(`🔌 Connecting to S7 PLC at ${PLC_HOST}:${PLC_PORT} slot ${PLC_SLOT}`);
    return new S7Adapter({
      host: PLC_HOST,
      port: PLC_PORT,
      slot: PLC_SLOT,
    });
  }

  if (ADAPTER_TYPE === "modbus") {
    const { ModbusAdapter } = await import("./adapters/modbus.js");
    console.log(`🔌 Connecting to Modbus PLC at ${PLC_HOST}:${PLC_PORT}`);
    return new ModbusAdapter({
      host: PLC_HOST,
      port: PLC_PORT,
    });
  }

  throw new Error(`Unknown adapter: ${ADAPTER_TYPE}. Use: s7, modbus, simulator`);
}

// ─── Main ───
async function main() {
  const adapter = await createAdapter();

  try {
    await adapter.connect();
    console.log(`✅ Connected: ${adapter.name}`);
  } catch (err: any) {
    console.error(`❌ Connection failed: ${err.message}`);
    console.log("⚠️  Falling back to simulator...");
    const sim = new SimulatorAdapter();
    await sim.connect();
    Object.assign(adapter, sim);
  }

  // WebSocket server
  const wss = new WebSocketServer({ port: PORT });
  const clients = new Set<WebSocket>();

  console.log(`\n🏭 MCP PLC WebSocket Bridge`);
  console.log(`   ws://localhost:${PORT}`);
  console.log(`   Adapter: ${adapter.name}`);
  console.log(`   Poll: ${POLL_INTERVAL}ms`);
  console.log(`   Waiting for dashboard connections...\n`);

  // Broadcast to all connected clients
  function broadcast(data: any) {
    const msg = JSON.stringify(data);
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    }
  }

  // Handle new connections
  wss.on("connection", (ws) => {
    clients.add(ws);
    console.log(`📡 Dashboard connected (${clients.size} total)`);

    // Send initial data immediately
    sendFullUpdate(adapter).then(data => ws.send(JSON.stringify(data)));

    ws.on("close", () => {
      clients.delete(ws);
      console.log(`📡 Dashboard disconnected (${clients.size} total)`);
    });

    ws.on("message", async (msg) => {
      try {
        const cmd = JSON.parse(msg.toString());
        if (cmd.type === "write_setpoint" && adapter.writeSetpoint) {
          await adapter.writeSetpoint(cmd.parameter, cmd.value);
          console.log(`⚙️  Setpoint written: ${cmd.parameter} = ${cmd.value}`);
          // Broadcast updated setpoints
          const setpoints = await adapter.readSetpoints();
          broadcast({ type: "setpoints", data: setpoints });
        }
        if (cmd.type === "request_update") {
          const data = await sendFullUpdate(adapter);
          ws.send(JSON.stringify(data));
        }
      } catch (err) {
        console.error("Message error:", err);
      }
    });
  });

  // Poll PLC and broadcast
  async function poll() {
    if (clients.size === 0) return;

    try {
      const data = await sendFullUpdate(adapter);
      broadcast(data);
    } catch (err: any) {
      console.error(`Poll error: ${err.message}`);
      broadcast({ type: "error", message: err.message });
    }
  }

  setInterval(poll, POLL_INTERVAL);

  // Graceful shutdown
  process.on("SIGINT", async () => {
    console.log("\n🛑 Shutting down...");
    await adapter.disconnect();
    wss.close();
    process.exit(0);
  });
}

async function sendFullUpdate(adapter: PLCAdapter) {
  const [sensors, alarms, status, setpoints, outputs] = await Promise.all([
    adapter.readSensors(),
    adapter.readAlarms(),
    adapter.readStatus(),
    adapter.readSetpoints(),
    adapter.readOutputs(),
  ]);

  return {
    type: "update",
    timestamp: new Date().toISOString(),
    adapter: adapter.name,
    sensors,
    alarms,
    status,
    setpoints,
    outputs,
  };
}

main().catch(console.error);
