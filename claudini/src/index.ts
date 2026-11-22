#! /usr/bin/env bun

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerDescribe } from './tool.ts';

const server = new McpServer({ name: 'claudini', version: '1.0.0' });

registerDescribe(server);

await server.connect(new StdioServerTransport());
