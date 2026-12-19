// docker compose for the end-to-end stack in docker-compose.test.yml at the repo root
import { execFile, execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const composeFile = resolve(dirname(fileURLToPath(import.meta.url)), '../../../docker-compose.test.yml')

// shows its output, for up and down
export const compose = (...args) => execFileSync('docker', ['compose', '-f', composeFile, ...args], { stdio: 'inherit' })

// gives its output, failing with what the command printed
export const composeOutput = (...args) => new Promise((resolvePromise, reject) => {
    execFile('docker', ['compose', '-f', composeFile, ...args], (error, stdout, stderr) => {
        if(error) {
            reject(new Error(`docker compose ${args.join(' ')}: ${stderr || error.message}`))
        } else {
            resolvePromise(stdout.trim())
        }
    })
})

// a command of the API's own CLI (API/cli), in the running API container
export const apiCommand = (...args) => composeOutput('exec', '-T', 'api', 'node', ...args)
