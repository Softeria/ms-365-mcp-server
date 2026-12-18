import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../src/cloud-config.js', () => ({
  getCloudEndpoints: () => ({
    graphApi: 'https://graph.microsoft.com',
    authority: 'https://login.microsoftonline.com',
  }),
  getGraphBaseUrl: () => 'https://graph.microsoft.com',
}));

vi.mock('../src/lib/microsoft-auth.js', () => ({
  refreshAccessToken: vi.fn(),
}));

vi.mock('@toon-format/toon', () => ({
  encode: (data: any) => JSON.stringify(data),
}));

const mockAuthManager = {
  getToken: vi.fn().mockResolvedValue('mock-token'),
};

const mockSecrets = {
  clientId: 'test-client-id',
  tenantId: 'test-tenant-id',
  clientSecret: 'test-client-secret',
  cloudType: 'global' as const,
};

const { default: GraphClient } = await import('../src/graph-client.js');

const graphBody = {
  '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#messages',
  value: [
    {
      id: '1',
      subject: 'Quote',
      from: { emailAddress: { name: 'Ana', address: 'ana@example.com' } },
    },
    {
      id: '2',
      subject: 'Invoice',
      from: { emailAddress: { name: 'Tom', address: 'tom@example.com' } },
    },
  ],
};
const { '@odata.context': _context, ...expected } = graphBody;

describe('JSON tool results are compact', () => {
  let graphClient: InstanceType<typeof GraphClient>;

  beforeEach(() => {
    vi.clearAllMocks();
    graphClient = new GraphClient(mockAuthManager as any, mockSecrets);
  });

  it('serializes a Graph response without indentation', async () => {
    const mockFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(graphBody), { status: 200 }));

    const result = await graphClient.graphRequest('/me/messages');

    expect(result.content[0].text).toBe(JSON.stringify(expected));
    mockFetch.mockRestore();
  });

  it('serializes a Graph response with headers without indentation', async () => {
    const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify(graphBody), {
        status: 200,
        headers: { ETag: 'W/"1"' },
      })
    );

    const result = await graphClient.graphRequest('/me/messages', { includeHeaders: true });
    const text = result.content[0].text;

    expect(JSON.parse(text).value).toEqual(expected.value);
    expect(text).toBe(JSON.stringify(JSON.parse(text)));
    mockFetch.mockRestore();
  });
});
