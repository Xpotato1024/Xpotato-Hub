import { createServer } from 'node:http'
import { createApp } from './app.mjs'

createServer(createApp()).listen(4177, '127.0.0.1', () => {
  console.log('http://127.0.0.1:4177/')
})
