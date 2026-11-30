import { fetchServiceGet, propagateBusinessError } from './service-http';

describe('Safe inter-service GET retries', () => {
  const original = global.fetch;
  const mock = jest.fn();
  beforeEach(() => {
    mock.mockReset();
    global.fetch = mock;
  });
  afterAll(() => {
    global.fetch = original;
  });
  it.each([500, 503, 504])('retries %i once', async (status) => {
    mock
      .mockResolvedValueOnce(new Response('{}', { status }))
      .mockResolvedValueOnce(new Response('{}'));
    expect(
      (await fetchServiceGet(new URL('http://service.test'), {})).status,
    ).toBe(200);
    expect(mock).toHaveBeenCalledTimes(2);
  });
  it('retries network errors and retains the final timeout error', async () => {
    const error = Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    mock.mockRejectedValue(error);
    await expect(
      fetchServiceGet(new URL('http://service.test'), {}),
    ).rejects.toBe(error);
    expect(mock).toHaveBeenCalledTimes(2);
  });
  it.each([400, 401, 403, 404, 409, 422])(
    'does not retry %i',
    async (status) => {
      mock.mockResolvedValue(new Response('{}', { status }));
      expect(
        (await fetchServiceGet(new URL('http://service.test'), {})).status,
      ).toBe(status);
      expect(mock).toHaveBeenCalledTimes(1);
    },
  );
  it('preserves business errors and leaves the response readable', async () => {
    const response = new Response(
      JSON.stringify({
        error: {
          code: 'VERSION_CONFLICT',
          message: 'Stale version',
          details: {},
        },
      }),
      { status: 409 },
    );
    await expect(propagateBusinessError(response)).rejects.toMatchObject({
      status: 409,
      response: { code: 'VERSION_CONFLICT' },
    });
    expect(await response.json()).toHaveProperty('error');
  });
});
