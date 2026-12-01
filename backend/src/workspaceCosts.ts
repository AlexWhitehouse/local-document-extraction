type Work = {
  run(): Promise<boolean>;
  running?: Promise<void>;
  nextAt: number;
  lastErrorAt: number;
};

const workspaces = new Set<Work>();

let timer: ReturnType<typeof setTimeout> | undefined;

let running = false;

async function update(work: Work) {
  try {
    work.nextAt = Date.now() + (await work.run() ? 50 : 1000);
  } catch (error) {
    work.nextAt = Date.now() + 1000;

    if (Date.now() - work.lastErrorAt > 60000) {
      console.error("Workspace cost summaries could not be updated", error instanceof Error ? error.message : "Unknown error");
      work.lastErrorAt = Date.now();
    }
  }
}

/** One global work budget, shared by all Workspace cost projections. */
function schedule() {
  if (timer || running || !workspaces.size) return;
  timer = setTimeout(async () => {
    timer = undefined;
    running = true;

    for (const work of workspaces) {
      if (work.nextAt > Date.now()) continue;
      workspaces.delete(work);
      workspaces.add(work);
      work.running = update(work);
      await work.running;
      work.running = undefined;
      break;
    }

    running = false;
    schedule();
  }, 50);
  timer.unref();
}

export function scheduleWorkspaceCostUpdates(run: Work["run"]) {
  const work: Work = { run, nextAt: 0, lastErrorAt: 0 };
  workspaces.add(work);
  schedule();

  return async () => {
    workspaces.delete(work);

    if (!workspaces.size && timer) {
      clearTimeout(timer);
      timer = undefined;
    }

    await work.running;
  };
}
