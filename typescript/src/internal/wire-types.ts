/**
 * The JSON the agent sends and accepts, field for field. `test/wire-types.test.ts` compares
 * every type exported here with the schema of the same name in the agent's OpenAPI spec.
 */
import type { ProcessState } from "../types.js";

export type ProcessSpec = {
  cmd?: string[];
  shell?: string;
  cwd?: string;
  env?: { [key: string]: string };
  timeout_seconds?: number;
};

export type OutputStreamStats = {
  total_bytes: number;
  retained_from: number;
  truncated: boolean;
};

export type Process = {
  id: string;
  state: ProcessState;
  spec: ProcessSpec;
  pid?: number;
  exit_code?: number;
  signal?: string;
  timed_out?: boolean;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  stdout: OutputStreamStats;
  stderr: OutputStreamStats;
};

export type ProcessList = { processes: Process[] };

export type OutputEvent = {
  type: "stdout" | "stderr" | "gap" | "exit";
  offset?: number;
  data?: string;
  stream?: "stdout" | "stderr";
  from?: number;
  to?: number;
  state?: ProcessState;
  exit_code?: number;
  signal?: string;
  timed_out?: boolean;
};

export type PortExposure = {
  port: number;
  rand: string;
  hostname: string;
  url: string;
  created_at: string;
};

export type PortExposureList = { ports: PortExposure[] };

export type FileInfo = {
  path: string;
  size: number;
  mode: string;
  mod_time: string;
};
