import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { BenchmarkProfile, EngineId, WorkloadId } from './types.ts';
import { ALL_WORKLOAD_IDS } from './workloads.ts';
import { formatMarkdownReport, runBenchmarks } from './runner.ts';

function parseArgs(argv: string[]) {
  let profile: BenchmarkProfile = 'standard';
  let rounds: number | undefined;
  let warmupRounds: number | undefined;
  let seed: number | undefined;
  let workloads: WorkloadId[] | undefined;
  let engineIds: EngineId[] | undefined;
  let includePhysics = false;
  let includeNetwork = false;
  let onlyPhysics = false;
  let onlyNetwork = false;
  let outJson: string | undefined;
  let outMd: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--profile' && argv[i + 1]) {
      const p = argv[++i] as BenchmarkProfile;
      if (!['quick', 'standard', 'acceptance-scale'].includes(p)) {
        throw new Error(`Invalid --profile "${p}". Expected quick | standard | acceptance-scale.`);
      }
      profile = p;
    } else if (arg === '--rounds' && argv[i + 1]) {
      rounds = Number(argv[++i]);
      if (!Number.isInteger(rounds) || rounds < 1) throw new Error('--rounds must be a positive integer');
    } else if (arg === '--warmup' && argv[i + 1]) {
      warmupRounds = Number(argv[++i]);
      if (!Number.isInteger(warmupRounds) || warmupRounds < 0) throw new Error('--warmup must be >= 0');
    } else if (arg === '--seed' && argv[i + 1]) {
      seed = Number(argv[++i]);
    } else if (arg === '--workloads' && argv[i + 1]) {
      workloads = argv[++i]!.split(',') as WorkloadId[];
      for (const w of workloads) {
        if (!ALL_WORKLOAD_IDS.includes(w)) {
          throw new Error(`Unknown workload "${w}". Available: ${ALL_WORKLOAD_IDS.join(', ')}`);
        }
      }
    } else if (arg === '--engines' && argv[i + 1]) {
      engineIds = argv[++i]!.split(',') as EngineId[];
    } else if (arg === '--physics') {
      includePhysics = true;
    } else if (arg === '--network') {
      includeNetwork = true;
    } else if (arg === '--only-physics') {
      onlyPhysics = true;
      includePhysics = true;
    } else if (arg === '--only-network') {
      onlyNetwork = true;
      includeNetwork = true;
    } else if (arg === '--out' && argv[i + 1]) {
      outJson = argv[++i]!;
    } else if (arg === '--md' && argv[i + 1]) {
      outMd = argv[++i]!;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    help,
    profile,
    rounds,
    warmupRounds,
    seed,
    workloads,
    engineIds,
    includePhysics,
    includeNetwork,
    onlyPhysics,
    onlyNetwork,
    outJson,
    outMd,
  };
}

function printHelp() {
  console.log(`Folio Reproducible Benchmark CLI (specs/005)

Usage:
  bun src/cli.ts [options]

Options:
  --profile <quick|standard|acceptance-scale>   Workload scale profile (default: standard)
  --rounds <n>                                  Paired measurement rounds (default: 10 standard, 3 quick)
  --warmup <n>                                  Warmup rounds (default: 2 standard, 1 quick)
  --seed <n>                                    Deterministic PRNG seed (default: 2026005)
  --workloads <id,id,...>                       Subset of: ${ALL_WORKLOAD_IDS.join(',')}
  --engines <id,id,...>                         Subset of: folio-core,automerge,loro
  --physics                                     Include local hardware ceiling & link lower-bound probes
  --network                                     Include loopback HTTP network efficiency benchmarks
  --only-physics                                Run only physical ceiling & link lower-bound probes
  --only-network                                Run only loopback HTTP network efficiency benchmarks
  --out <path>                                  Write full JSON report to file
  --md <path>                                   Write Markdown report to file
  -h, --help                                    Show this help
`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const report = await runBenchmarks({
    profile: opts.profile,
    rounds: opts.rounds,
    warmupRounds: opts.warmupRounds,
    seed: opts.seed,
    workloads: opts.workloads,
    engineIds: opts.engineIds,
    includePhysics: opts.includePhysics,
    includeNetwork: opts.includeNetwork,
    onlyPhysics: opts.onlyPhysics,
    onlyNetwork: opts.onlyNetwork,
  });

  const md = formatMarkdownReport(report);
  console.log(md);

  if (opts.outJson) {
    const p = resolve(opts.outJson);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.error(`[folio-bench] JSON report written to ${p}`);
  }
  if (opts.outMd) {
    const p = resolve(opts.outMd);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `${md}\n`, 'utf8');
    console.error(`[folio-bench] Markdown report written to ${p}`);
  }
}

main().catch((err) => {
  console.error('[folio-bench] fatal error:', err);
  process.exit(1);
});
