// Entry point for Cloudflare. The shop itself is in shop.js, the back end in admin.js.
import shop, { StoreDB } from './shop.js';
export { StoreDB };
export default shop;
