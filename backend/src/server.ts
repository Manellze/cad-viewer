import { buildApp } from './app.js'
import { config } from './config/env.js'
import { closePool } from './db/pool.js'

async function start(): Promise<void> {
  const app = await buildApp()

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info(`Recebido ${signal}, encerrando servidor...`)
    await app.close()
    await closePool()
    process.exit(0)
  }

  process.on('SIGINT', () => {
    void shutdown('SIGINT')
  })
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM')
  })

  await app.listen({ port: config.port, host: config.host })
  app.log.info(`AC CAD Platform API ativa em http://${config.host}:${config.port}`)
}

start().catch((err) => {
  console.error('[server] Falha ao iniciar API:', err)
  process.exit(1)
})
