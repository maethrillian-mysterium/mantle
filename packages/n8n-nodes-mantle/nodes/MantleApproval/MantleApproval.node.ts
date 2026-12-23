import type { IExecuteFunctions, INodeExecutionData, INodeType, INodeTypeDescription } from 'n8n-workflow';

export class MantleApproval implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Mantle Send and Wait for Approval',
    name: 'mantleApproval',
    group: ['transform'],
    version: 1,
    description: 'Send an approval request to Mantle and wait for a human decision',
    defaults: { name: 'Mantle Send and Wait for Approval' },
    // 'main' is the value of NodeConnectionTypes.Main; a literal keeps the build free of runtime n8n imports.
    inputs: ['main'],
    outputs: ['main'],
    properties: [],
  };

  // TODO(T8.2): create request via POST /v1/requests, wait, backstop + cancel.
  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    throw new Error('Mantle Send and Wait for Approval: not implemented');
  }
}
