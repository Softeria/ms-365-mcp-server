import { z } from 'zod';

export type HttpMethod = 'get' | 'post' | 'put' | 'delete' | 'patch';

export type Parameter = {
  name: string;
  type: 'Query' | 'Path' | 'Body' | 'Header';
  schema: z.ZodType<any>;
  description?: string;
};

export type Endpoint = {
  method: HttpMethod;
  path: string;
  alias: string;
  description?: string;
  requestFormat: 'json' | 'binary' | 'form-data' | 'form-url' | 'text';
  parameters?: Parameter[];
  response: z.ZodType<any>;
  errors?: Array<{
    status: number;
    description?: string;
    schema?: z.ZodType<any>;
  }>;
};

export type Endpoints = Endpoint[];

/** A parameter after hack.ts: name is what the tool exposes, wireName what Graph gets */
export type ToolParameter = Parameter & {
  /** The spec name, kept for the request: $top, startDateTime */
  wireName: string;
};

export type ToolEndpoint = Omit<Endpoint, 'parameters'> & { parameters: ToolParameter[] };
