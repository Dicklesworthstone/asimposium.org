/**
 * Use no connection that the local runtime has already closed.
 *
 * A fixture call goes through Wrangler's binding proxy, which stops Node's main
 * thread until the Worker answers, and an awaited plain value does not let the
 * event loop run either. The runtime closes a connection after fifteen idle
 * seconds. The client retires its own idle connections after one second, but by
 * a timer that cannot run meanwhile, so on a busy machine the next request, or
 * the next direct D1 call, went out on a closed connection.
 *
 * One turn of the event loop lets that timer run first. Nothing is sent twice:
 * a request that fails still fails its lane.
 */
export const eventLoopTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

function turningAfterEachCall(fixtures) {
  return new Proxy(fixtures, {
    get(target, key) {
      const value = target[key];
      if (key === "then" || typeof value !== "function") return value;
      return async (...args) => {
        try {
          return await value(...args);
        } finally {
          await eventLoopTurn();
        }
      };
    },
  });
}

/** The last Worker log lines by name only: a line can hold private text. */
function lastStages(logs) {
  return logs.slice(-5).map((log) => {
    try {
      const { stage, status, code } = JSON.parse(log.message);
      if (typeof stage === "string") return { stage, status, code };
    } catch {
      // Not one of the Worker's own records.
    }
    return { level: log.level, characters: log.message.length };
  });
}

export function withLiveConnections(worker, workerLogs) {
  const send = worker.fetch.bind(worker);
  const openExport = worker.getExport.bind(worker);
  let lastAnswer = performance.now();
  worker.getExport = async (...args) => turningAfterEachCall(await openExport(...args));
  worker.fetch = async (input, init) => {
    // A lane's own long synchronous work stops the thread as well.
    await eventLoopTurn();
    try {
      const response = await send(input, init);
      lastAnswer = performance.now();
      return response;
    } catch (error) {
      console.error(
        JSON.stringify({
          stage: "worker-connection-failed",
          method: init?.method ?? "GET",
          route: new URL(typeof input === "string" ? input : input.url).pathname,
          code: error?.cause?.code ?? error?.code ?? null,
          ms_since_last_answer: Math.round(performance.now() - lastAnswer),
          last_worker_logs: lastStages(workerLogs()),
        }),
      );
      throw error;
    }
  };
  return worker;
}
