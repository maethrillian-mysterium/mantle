import type { IExecuteFunctions, INodeExecutionData, INodeType, INodeTypeDescription } from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

export class MantleApproval implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Mantle Send and Wait for Approval',
    name: 'mantleApproval',
    group: ['transform'],
    version: 1,
    description: 'Send an approval request to Mantle and wait for a human decision',
    defaults: { name: 'Mantle Send and Wait for Approval' },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    properties: [],
  };

  // TODO(T8.2): create request via POST /v1/requests, wait, backstop + cancel.
  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    throw new Error('Mantle Send and Wait for Approval: not implemented');
  }
}
