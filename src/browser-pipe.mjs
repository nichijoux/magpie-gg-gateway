// One Windows Bun worker owns both extra file descriptors for one browser.
// The private message channel carries bytes. Null signals shutdown.
import { spawn } from "node:child_process"
import { parentPort, workerData } from "node:worker_threads"

const { binary, directory, args } = workerData
const browser = spawn(binary, args, {
  cwd: directory, windowsHide: true, shell: false,
  stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
})

let finished = false
function finish() {
  if (finished) return
  finished = true
  parentPort.postMessage(null)
  parentPort.close()
}
browser.once("error", finish)
browser.once("exit", finish)

const [, , , writer, reader] = browser.stdio
function stop() {
  if (!finished) browser.kill()
}
writer.on("error", stop)
reader.on("error", stop)
reader.on("data", data => parentPort.postMessage(data))
parentPort.on("message", packet => {
  if (packet === null) stop()
  else if (!finished) writer.write(Buffer.from(packet))
})
parentPort.on("close", stop)
