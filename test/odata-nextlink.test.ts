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

describe('OData nextLink preservation', () => {
  let graphClient: InstanceType<typeof GraphClient>;

  beforeEach(() => {
    vi.clearAllMocks();
    graphClient = new GraphClient(mockAuthManager as any, mockSecrets);
  });

  it('should preserve @odata.nextLink and @odata.count in response while removing other @odata properties', async () => {
    const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#messages',
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$skip=10',
          '@odata.count': 42,
          value: [{ id: '1', subject: 'Test' }],
        }),
        { status: 200 }
      )
    );

    const result = await graphClient.graphRequest('/me/messages');
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed['@odata.nextLink']).toBe('https://graph.microsoft.com/v1.0/me/messages?$skip=10');
    expect(parsed['@odata.context']).toBeUndefined();
    expect(parsed['@odata.count']).toBe(42);

    mockFetch.mockRestore();
  });

  it('should work when response has no @odata.nextLink', async () => {
    const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#messages',
          value: [{ id: '1', subject: 'Test' }],
        }),
        { status: 200 }
      )
    );

    const result = await graphClient.graphRequest('/me/messages');
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed['@odata.nextLink']).toBeUndefined();
    expect(parsed['@odata.context']).toBeUndefined();

    mockFetch.mockRestore();
  });

  // Each SharePoint list item read with $expand=fields carries its own metadata URL (#893)
  it("strips a property's own annotations but keeps a nested collection's nextLink and count", async () => {
    const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          value: [
            {
              id: '1',
              '@microsoft.graph.downloadUrl': 'https://example.sharepoint.com/download',
              'fields@odata.context':
                "https://graph.microsoft.com/v1.0/$metadata#drives('x')/list/items('1')/fields/$entity",
              'fields@odata.type': '#microsoft.graph.fieldValueSet',
              fields: { FileLeafRef: 'a.txt' },
              'children@odata.nextLink': 'https://graph.microsoft.com/v1.0/next',
              'children@odata.count': 3,
            },
          ],
        }),
        { status: 200 }
      )
    );

    const result = await graphClient.graphRequest('/drives/x/list/items');

    expect(JSON.parse(result.content[0].text).value[0]).toEqual({
      id: '1',
      '@microsoft.graph.downloadUrl': 'https://example.sharepoint.com/download',
      fields: { FileLeafRef: 'a.txt' },
      'children@odata.nextLink': 'https://graph.microsoft.com/v1.0/next',
      'children@odata.count': 3,
    });

    mockFetch.mockRestore();
  });

  it('strips the same annotations from a body that carries its headers', () => {
    const result = graphClient.formatJsonResponse({
      data: {
        '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#items',
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next',
        value: [{ id: '1', 'fields@odata.context': 'https://graph.microsoft.com/x', fields: {} }],
      },
      _headers: { etag: 'W/"1"' },
    });

    expect(JSON.parse(result.content[0].text)).toEqual({
      '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next',
      value: [{ id: '1', fields: {} }],
    });
  });
});
