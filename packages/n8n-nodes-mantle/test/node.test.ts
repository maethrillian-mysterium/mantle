import { describe, expect, it } from 'vitest';
import { MantleApproval } from '../nodes/MantleApproval/MantleApproval.node';
import type { IExecuteFunctions } from 'n8n-workflow';
import pkg from '../package.json';

describe('MantleApproval node', () => {
  const node = new MantleApproval();
  it('describes itself', () => {
    expect(node.description.displayName).toBe('Mantle Send and Wait for Approval');
    expect(node.description.name).toBe('mantleApproval');
  });
  it('is registered in package.json n8n field', () => {
    expect(pkg.n8n.nodes).toContain('dist/nodes/MantleApproval/MantleApproval.node.js');
  });
  it('execute throws "not implemented"', async () => {
    const ctx = { getNode: () => node.description } as unknown as IExecuteFunctions;
    await expect(node.execute.call(ctx)).rejects.toThrow(/not implemented/i);
    await expect(node.execute.call(ctx)).rejects.toBeInstanceOf(Error);
  });
});
