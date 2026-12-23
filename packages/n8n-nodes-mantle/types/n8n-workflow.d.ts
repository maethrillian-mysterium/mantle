// Minimal type declarations for the parts of n8n-workflow this node uses.
//
// n8n-workflow is published under n8n's Sustainable Use License, not an OSI license, and it pulls in packages with
// open advisories (axios, zod 3, semver 7.7). Mantle is AGPL-3.0, so it keeps n8n-workflow out of its dependency tree:
// the node imports only TYPES from it (erased at build time) and n8n supplies the real module at runtime as the
// declared peer dependency. Keep these declarations a strict subset of n8n-workflow's own shapes; widen them when a
// task needs more of the API (T8.2).
declare module 'n8n-workflow' {
  export interface INodeExecutionData {
    json: Record<string, unknown>;
  }
  export interface IExecuteFunctions {
    getNode(): unknown;
  }
  export interface INodeProperties {
    displayName: string;
    name: string;
    type: string;
    default: unknown;
  }
  export interface INodeTypeDescription {
    displayName: string;
    name: string;
    group: string[];
    version: number;
    description: string;
    defaults: { name: string };
    inputs: string[];
    outputs: string[];
    properties: INodeProperties[];
  }
  export interface INodeType {
    description: INodeTypeDescription;
    execute?(this: IExecuteFunctions): Promise<INodeExecutionData[][]>;
  }
}
