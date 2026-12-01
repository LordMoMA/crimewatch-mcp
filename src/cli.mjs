#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCrimeWatchServer } from './server.mjs';

serveStdio(() => createCrimeWatchServer({ apiKey: process.env.CRIMEWATCH_API_KEY }), {
  onerror: () => console.error('CrimeWatch MCP stdio transport error.'),
});
