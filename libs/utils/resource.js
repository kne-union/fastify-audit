// 根通配与静态资源属于前端资源请求，不进入接口调用
const CATCH_ALL = new Set(['*', '/*', '/**']);
const STATIC = /\.(js|mjs|css|map|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|otf|eot|mp4|mp3|webm|html|htm)$/i;
const CATCH_ALL_ROUTES = ['/*', '*', '/**'];

const pathOf = url => String(url || '').split('?')[0];
const isCatchAllRoute = route => CATCH_ALL.has(route);
const isStaticPath = value => STATIC.test(pathOf(value));
const isResourceRequest = (route, path) => isCatchAllRoute(route) || isStaticPath(route) || isStaticPath(path);
const routePath = dim => {
  const index = String(dim || '').indexOf(' ');
  return index > 0 ? dim.slice(index + 1) : dim;
};
const isCatchAllDim = dim => isCatchAllRoute(routePath(dim));

module.exports = { CATCH_ALL, CATCH_ALL_ROUTES, pathOf, isCatchAllRoute, isStaticPath, isResourceRequest, routePath, isCatchAllDim };
