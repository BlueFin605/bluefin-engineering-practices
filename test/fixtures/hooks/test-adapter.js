// Test-only adapter: a Write of a file becomes a `file.changed` event.
export function mapEvents(hookType, payload) {
  if (hookType !== 'PostToolUse' || payload.tool_name !== 'Write') return [];
  const abs = String(payload.tool_input.file_path).replace(/\\/g, '/');
  const root = String(payload.cwd).replace(/\\/g, '/').replace(/\/$/, '');
  return [{ event: 'file.changed', data: { changedFiles: [abs.startsWith(`${root}/`) ? abs.slice(root.length + 1) : abs] } }];
}
