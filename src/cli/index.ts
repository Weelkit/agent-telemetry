#!/usr/bin/env node
import { SDK_VERSION } from "../version";
import { doctor, DOCTOR_HELP } from "./doctor";
import { explain, EXPLAIN_HELP } from "./explain";
import { inspect, INSPECT_HELP } from "./inspect";
import { clean, out, UsageError } from "./output";

const HELP = `agent-telemetry ${SDK_VERSION}

  inspect          Watch requests on a local page and see the reason for every label
  doctor <url>     Check the setup of a running site, and say how to repair it
  explain <url>    Label one request, a HAR file or an access log

agent-telemetry <command> --help shows the options.`;

const COMMANDS: Record<string, { run: (args: string[]) => Promise<number>; help: string }> = {
  explain: { run: explain, help: EXPLAIN_HELP },
  doctor: { run: doctor, help: DOCTOR_HELP },
  inspect: { run: inspect, help: INSPECT_HELP },
};

async function main([name, ...args]: string[]): Promise<number> {
  if (name === undefined || name === "-h" || name === "--help" || name === "help") return out(HELP), name === undefined ? 2 : 0;
  if (name === "-v" || name === "--version") return out(SDK_VERSION), 0;
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name]! : undefined;
  if (!command) throw new UsageError(`There is no command "${clean(name, 40)}".\n\n${HELP}`);
  if (args.includes("--help") || args.includes("-h")) return out(command.help), 0;
  return command.run(args);
}

// `agent-telemetry explain … | head` closes the pipe before we are done. That is not an error.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    // `parseArgs` explains unknown options well enough itself.
    const usage = err instanceof UsageError || (err as { code?: string }).code?.startsWith("ERR_PARSE_ARGS") === true;
    console.error(usage ? (err as Error).message : err);
    process.exitCode = usage ? 2 : 1;
  },
);
