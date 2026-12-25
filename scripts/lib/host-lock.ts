import net from 'node:net';

export async function withHostLock<T>(body: () => Promise<T>): Promise<{ busy: true } | { busy: false; value: T }> {
  const port = Number(process.env.GPU_LEDGER_HOST_LOCK_PORT?.trim() || 41853); // 0 = any free port: isolated tests only
  const server = net.createServer((socket) => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return { busy: true };
    throw error;
  }
  try {
    return { busy: false, value: await body() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
