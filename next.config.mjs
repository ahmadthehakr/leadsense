export default {
  poweredByHeader: false,
  async rewrites() {
    return process.env.NEXT_API_ORIGIN ? [{ source: '/api/:path*', destination: process.env.NEXT_API_ORIGIN + '/api/:path*' }] : [];
  }
};
