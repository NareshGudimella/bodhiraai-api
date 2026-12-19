import { trustProxy } from './app.setup';

describe('trustProxy', () => {
  it('adds the private ranges (the load balancer) to the trusted list', () => {
    expect(trustProxy()).toBe('loopback, uniquelocal');
    expect(trustProxy('loopback')).toBe('loopback, uniquelocal');
    expect(trustProxy('loopback, uniquelocal')).toBe('loopback, uniquelocal');
  });
  it('keeps a hop count or true as is', () => {
    expect(trustProxy('2')).toBe(2);
    expect(trustProxy('true')).toBe(true);
  });
});
