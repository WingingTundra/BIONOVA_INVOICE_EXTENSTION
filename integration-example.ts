// 1. At the top of server.ts:
import { registerInvoiceRoutes } from './backend/invoice-module.mjs';

// 2. Inside your server startup, after authentication helpers, before SPA fallback:
// Existing imports/variables app, path, DATA_DIR, getAuthUser and canAdmin are reused.
const invoiceStore = registerInvoiceRoutes(app, {
  databaseFile: path.join(DATA_DIR, 'invoices.sqlite'),
  allowedOrigin: 'https://bionovaac.ir',
  requireFinance: (req: any, res: any, next: any) => {
    const user = getAuthUser(req);
    if (!user || !canAdmin(user, 'finance')) {
      return res.status(403).json({ error: 'دسترسی به حسابداری مجاز نیست.' });
    }
    req.user = user;
    next();
  },
});
// Add invoiceStore.close() to the server's EXISTING graceful shutdown callback,
// after the HTTP listener has closed and outstanding requests have completed.
