const express = require('express');
const helmet = require('helmet');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { randomUUID, randomBytes, createHash, timingSafeEqual, scryptSync } = require('crypto');

const db = require('./database');
const storage = require('./storage');
const websiteManagement = require('./website-management');
const { createWebsite, WebsiteError } = require('./website-service');
const { createWebsiteDelivery } = require('./website-delivery');

const UPLOAD_DIR = path.resolve(__dirname, '../data/tmp-uploads');

fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
fs.chmodSync(UPLOAD_DIR, 0o700);

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function parseId(value, name) {
  const id = Number(value);

  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new ApiError(400, 'INVALID_INPUT', `Invalid ${name}.`);
  }

  return id;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => {
      callback(null, UPLOAD_DIR);
    },
    filename: (_req, _file, callback) => {
      callback(null, `${randomUUID()}.upload`);
    }
  }),
  limits: {
    fileSize: storage.LIMITS.MAX_UPLOAD_BYTES,
    files: 1,
    fields: 0,
    parts: 1
  }
});

function createApp(options = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use(helmet());
  app.use(express.json({ limit: '1mb' }));

  const rateLimit = require('express-rate-limit');

  app.use('/api/auth/request-otp', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false
  }));

  app.use('/api/auth/verify-otp', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false
  }));

  app.use('/api', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 100,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
      success: false,
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many requests. Please try again later.'
      }
    }
  }));

  app.get('/api/health', (_req, res) => {
    res.json({
      success: true,
      application: 'HostKashmir',
      status: 'healthy',
      timestamp: new Date().toISOString()
    });
  });


  const auth = options.auth;

  // Separate administrator authentication. The password is supplied only
  // through the backend environment and is never embedded in frontend code.
  app.use('/api/admin', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  const adminSessions = new Map();
  const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
  const sitesRoot = path.resolve(__dirname, '../data/sites');
  db.exec(\`
    CREATE TABLE IF NOT EXISTS admin_credentials (id INTEGER PRIMARY KEY CHECK(id=1), salt TEXT NOT NULL, password_hash TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS admin_activity (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, target_type TEXT, target_id INTEGER, details TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
  \`);
  if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'phone')) db.exec('ALTER TABLE users ADD COLUMN phone TEXT');
  if (!db.prepare('SELECT id FROM admin_credentials WHERE id=1').get() && process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.length >= 16) {
    const salt = randomBytes(16).toString('hex');
    db.prepare('INSERT INTO admin_credentials(id,salt,password_hash) VALUES(1,?,?)').run(salt, scryptSync(process.env.ADMIN_PASSWORD,salt,64).toString('hex'));
  }

  function readCookie(req, name) {
    for (const part of (req.headers.cookie || '').split(';')) {
      const i=part.indexOf('=');
      if(i>=0 && part.slice(0,i).trim()===name) { try{return decodeURIComponent(part.slice(i+1).trim());}catch{return null;} }
    }
    return null;
  }
  function requireAdmin(req,res,next) {
    const token=readCookie(req,'hk_admin_session');
    if(!token || token.length>200) return res.status(401).json({success:false,error:{code:'ADMIN_UNAUTHENTICATED',message:'Administrator sign-in is required.'}});
    const key=createHash('sha256').update(token).digest('hex'), session=adminSessions.get(key);
    if(!session || session.expiresAt<=Date.now()){adminSessions.delete(key);return res.status(401).json({success:false,error:{code:'ADMIN_UNAUTHENTICATED',message:'Administrator session expired.'}});}
    next();
  }
  function logAdmin(action,type=null,id=null,details=null){
    db.prepare('INSERT INTO admin_activity(action,target_type,target_id,details) VALUES(?,?,?,?)').run(action,type,id,details?JSON.stringify(details):null);
  }
  function issueAdminSession(res){
    const token=randomBytes(32).toString('base64url'), expiresAt=Date.now()+ADMIN_SESSION_TTL_MS;
    adminSessions.set(createHash('sha256').update(token).digest('hex'),{expiresAt});
    res.setHeader('Set-Cookie',\`hk_admin_session=\${encodeURIComponent(token)}; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Expires=\${new Date(expiresAt).toUTCString()}\`);
    return expiresAt;
  }
  const adminLoginLimiter=rateLimit({windowMs:15*60*1000,limit:5,standardHeaders:'draft-8',legacyHeaders:false});
  app.post('/api/admin/login',adminLoginLimiter,(req,res)=>{
    checkAuthOrigin(req);
    const c=db.prepare('SELECT salt,password_hash FROM admin_credentials WHERE id=1').get(), p=req.body&&req.body.password;
    if(!c) return res.status(503).json({success:false,error:{code:'ADMIN_NOT_CONFIGURED',message:'Admin credentials are not configured.'}});
    if(typeof p!=='string'||p.length>256) return res.status(401).json({success:false,error:{code:'ADMIN_INVALID_PASSWORD',message:'Incorrect password.'}});
    const candidate=scryptSync(p,c.salt,64), expected=Buffer.from(c.password_hash,'hex');
    if(candidate.length!==expected.length||!timingSafeEqual(candidate,expected)) return res.status(401).json({success:false,error:{code:'ADMIN_INVALID_PASSWORD',message:'Incorrect password.'}});
    res.json({success:true,expiresAt:issueAdminSession(res)});
  });
  app.get('/api/admin/me',requireAdmin,(_req,res)=>res.json({success:true,administrator:true}));
  app.post('/api/admin/logout',requireAdmin,(req,res)=>{
    const t=readCookie(req,'hk_admin_session'); if(t)adminSessions.delete(createHash('sha256').update(t).digest('hex'));
    res.setHeader('Set-Cookie','hk_admin_session=; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0');res.json({success:true});
  });
  app.post('/api/admin/password',requireAdmin,(req,res)=>{
    checkAuthOrigin(req);
    const p=req.body||{}, c=db.prepare('SELECT salt,password_hash FROM admin_credentials WHERE id=1').get();
    if(!c||typeof p.currentPassword!=='string'||typeof p.newPassword!=='string')return res.status(400).json({success:false,error:{code:'INVALID_INPUT',message:'Enter both passwords.'}});
    const old=scryptSync(p.currentPassword,c.salt,64), expected=Buffer.from(c.password_hash,'hex');
    if(old.length!==expected.length||!timingSafeEqual(old,expected))return res.status(401).json({success:false,error:{code:'ADMIN_INVALID_PASSWORD',message:'Current password is incorrect.'}});
    if(p.newPassword.length<16||p.newPassword.length>256)return res.status(400).json({success:false,error:{code:'INVALID_INPUT',message:'New password must be 16–256 characters.'}});
    const salt=randomBytes(16).toString('hex'), hash=scryptSync(p.newPassword,salt,64).toString('hex');
    db.prepare('UPDATE admin_credentials SET salt=?,password_hash=?,updated_at=CURRENT_TIMESTAMP WHERE id=1').run(salt,hash);
    adminSessions.clear();logAdmin('admin_password_changed');
    res.setHeader('Set-Cookie','hk_admin_session=; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
    res.json({success:true,message:'Password changed. Sign in again.'});
  });
  app.get('/api/admin/overview',requireAdmin,(_req,res)=>{
    const users=db.prepare(\`SELECT COUNT(*) total,SUM(status='active') active,SUM(status='suspended') suspended FROM users\`).get();
    const websites=db.prepare(\`SELECT COUNT(*) total,SUM(status='active') active,SUM(status='suspended') suspended FROM websites\`).get();
    const deployments=db.prepare('SELECT COUNT(*) total,COALESCE(SUM(storage_bytes),0) storageBytes FROM website_versions').get();
    res.json({success:true,overview:{users,websites,deployments}});
  });
  app.get('/api/admin/users',requireAdmin,(req,res)=>{
    const q=String(req.query.search||'').trim().slice(0,100), like='%'+q+'%';
    const users=db.prepare(\`SELECT u.id,u.name,u.email,u.phone,u.email_verified emailVerified,u.status,u.created_at createdAt,COUNT(w.id) websiteCount FROM users u LEFT JOIN websites w ON w.user_id=u.id WHERE (?='' OR u.name LIKE ? OR u.email LIKE ? OR u.phone LIKE ?) GROUP BY u.id ORDER BY u.created_at DESC LIMIT 500\`).all(q,like,like,like);
    res.json({success:true,users});
  });
  app.get('/api/admin/users/:id',requireAdmin,(req,res)=>{
    const id=parseId(req.params.id,'user ID'), user=db.prepare('SELECT id,name,email,phone,email_verified emailVerified,status,created_at createdAt,updated_at updatedAt FROM users WHERE id=?').get(id);
    if(!user)return res.status(404).json({success:false,error:{code:'USER_NOT_FOUND',message:'Customer not found.'}});
    const websites=db.prepare(\`SELECT w.id,w.subdomain,w.visibility,w.status,w.created_at createdAt,COUNT(v.id) deploymentCount,COALESCE(SUM(v.storage_bytes),0) storageBytes FROM websites w LEFT JOIN website_versions v ON v.website_id=w.id WHERE w.user_id=? GROUP BY w.id ORDER BY w.created_at DESC\`).all(id);
    res.json({success:true,user,websites});
  });
  app.patch('/api/admin/users/:id/profile',requireAdmin,(req,res)=>{
    const id=parseId(req.params.id,'user ID'), body=req.body||{};
    const name=typeof body.name==='string'?body.name.trim().replace(/\s+/g,' '):null;
    const phone=typeof body.phone==='string'?body.phone.trim():null;
    if(name===null||name.length<2||name.length>80||phone===null||phone.length>30|| (phone && !/^\+?[0-9 ()-]{7,30}$/.test(phone)))
      return res.status(400).json({success:false,error:{code:'INVALID_INPUT',message:'Enter a valid name and phone number (or leave phone blank).'}});
    const r=db.prepare('UPDATE users SET name=?,phone=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(name,phone||null,id);
    if(!r.changes)return res.status(404).json({success:false,error:{code:'USER_NOT_FOUND',message:'Customer not found.'}});
    logAdmin('customer_profile_updated','user',id);res.json({success:true});
  });
  app.patch('/api/admin/users/:id/status',requireAdmin,(req,res)=>{
    const id=parseId(req.params.id,'user ID'), status=req.body&&req.body.status;
    if(!['active','suspended'].includes(status))return res.status(400).json({success:false,error:{code:'INVALID_INPUT',message:'Status must be active or suspended.'}});
    const r=db.prepare('UPDATE users SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status,id);
    if(!r.changes)return res.status(404).json({success:false,error:{code:'USER_NOT_FOUND',message:'Customer not found.'}});
    logAdmin('customer_status_changed','user',id,{status});res.json({success:true,status});
  });
  app.delete('/api/admin/users/:id',requireAdmin,async(req,res,next)=>{
    const id=parseId(req.params.id,'user ID'), user=db.prepare('SELECT id,email FROM users WHERE id=?').get(id);
    if(!user)return res.status(404).json({success:false,error:{code:'USER_NOT_FOUND',message:'Customer not found.'}});
    const ids=db.prepare('SELECT id FROM websites WHERE user_id=?').all(id).map(x=>x.id), moved=[];
    try{
      for(const wid of ids){const source=path.join(sitesRoot,String(wid)), tomb=path.join(sitesRoot,\`.admin-deleted-\${wid}-\${randomUUID()}\`);const st=await fs.promises.lstat(source).catch(e=>e.code==='ENOENT'?null:Promise.reject(e));if(st){await fs.promises.rename(source,tomb);moved.push({source,tomb});}}
      const result=db.prepare('DELETE FROM users WHERE id=?').run(id);if(result.changes!==1)throw new Error('Customer deletion failed.');
      for(const x of moved)await fs.promises.rm(x.tomb,{recursive:true,force:true});
      logAdmin('customer_deleted','user',id,{email:user.email,websiteCount:ids.length});res.json({success:true,deletedWebsites:ids.length});
    }catch(e){for(const x of moved.reverse())await fs.promises.rename(x.tomb,x.source).catch(()=>{});next(e);}
  });
  app.get('/api/admin/websites',requireAdmin,(_req,res)=>{
    const websites=db.prepare(\`SELECT w.id,w.subdomain,w.visibility,w.status,w.created_at createdAt,u.id ownerId,u.name ownerName,u.email ownerEmail,u.phone ownerPhone,COUNT(v.id) deploymentCount,COALESCE(SUM(v.storage_bytes),0) storageBytes FROM websites w JOIN users u ON u.id=w.user_id LEFT JOIN website_versions v ON v.website_id=w.id GROUP BY w.id ORDER BY w.created_at DESC LIMIT 500\`).all();
    res.json({success:true,websites});
  });
  app.patch('/api/admin/websites/:id/status',requireAdmin,(req,res)=>{
    const id=parseId(req.params.id,'website ID'), status=req.body&&req.body.status;
    if(!['active','suspended'].includes(status))return res.status(400).json({success:false,error:{code:'INVALID_INPUT',message:'Status must be active or suspended.'}});
    const r=db.prepare('UPDATE websites SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status,id);
    if(!r.changes)return res.status(404).json({success:false,error:{code:'WEBSITE_NOT_FOUND',message:'Website not found.'}});
    logAdmin('website_status_changed','website',id,{status});res.json({success:true,status});
  });
  app.delete('/api/admin/websites/:id',requireAdmin,async(req,res,next)=>{
    const id=parseId(req.params.id,'website ID'), site=db.prepare('SELECT subdomain FROM websites WHERE id=?').get(id);
    if(!site)return res.status(404).json({success:false,error:{code:'WEBSITE_NOT_FOUND',message:'Website not found.'}});
    const source=path.join(sitesRoot,String(id)), tomb=path.join(sitesRoot,\`.admin-deleted-\${id}-\${randomUUID()}\`);
    try{const st=await fs.promises.lstat(source).catch(e=>e.code==='ENOENT'?null:Promise.reject(e));if(st)await fs.promises.rename(source,tomb);
      try{db.prepare('DELETE FROM websites WHERE id=?').run(id);}catch(e){if(st)await fs.promises.rename(tomb,source).catch(()=>{});throw e;}
      if(st)await fs.promises.rm(tomb,{recursive:true,force:true});logAdmin('website_deleted','website',id,{subdomain:site.subdomain});res.json({success:true});
    }catch(e){next(e);}
  });
  app.get('/api/admin/activity',requireAdmin,(_req,res)=>{
    res.json({success:true,activity:db.prepare('SELECT id,action,target_type targetType,target_id targetId,details,created_at createdAt FROM admin_activity ORDER BY id DESC LIMIT 100').all()});
  });

  function checkAuthOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return;

    const expected = process.env.APP_ORIGIN || 'https://hostkashmir.gulfvs.com';
    if (origin !== expected) {
      throw new ApiError(403, 'INVALID_ORIGIN', 'Request origin is not allowed.');
    }
  }

  app.post('/api/auth/request-otp', async (req, res, next) => {
    try {
      checkAuthOrigin(req);
      if (!auth) {
        throw new ApiError(503, 'AUTHENTICATION_NOT_CONFIGURED',
          'Authentication is not configured.');
      }
      const result = await auth.requestOtp(req.body && req.body.email);
      res.status(202).json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/verify-otp', (req, res, next) => {
    try {
      checkAuthOrigin(req);
      if (!auth) {
        throw new ApiError(503, 'AUTHENTICATION_NOT_CONFIGURED',
          'Authentication is not configured.');
      }

      const result = auth.verifyOtp(
        req.body && req.body.email,
        req.body && req.body.code,
        req.body && req.body.name
      );

      res.setHeader(
        'Set-Cookie',
        `hk_session=${encodeURIComponent(result.token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Expires=${new Date(result.expiresAt).toUTCString()}`
      );

      res.json({ success: true, user: result.user });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/auth/profile', (req, res, next) => {
    try {
      checkAuthOrigin(req);
      if (!auth) {
        throw new ApiError(503, 'AUTHENTICATION_NOT_CONFIGURED',
          'Authentication is not configured.');
      }
      const user = auth.updateProfile(req, req.body && req.body.name, req.body && req.body.phone);
      res.json({ success: true, user });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/auth/me', (req, res, next) => {
    try {
      if (!auth) {
        throw new ApiError(503, 'AUTHENTICATION_NOT_CONFIGURED',
          'Authentication is not configured.');
      }
      res.json({ success: true, user: auth.currentUser(req) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/logout', (req, res, next) => {
    try {
      checkAuthOrigin(req);
      if (auth) auth.logout(req);
      res.setHeader(
        'Set-Cookie',
        'hk_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0'
      );
      res.json({ success: true });
    } catch (error) {
      next(error);
    }
  });


  // Production authentication remains closed until a real
  // server-side authentication provider is configured.
  const authenticate = options.authenticate;

  function requireAuthenticatedUser(req, res, next) {
    if (typeof authenticate !== 'function') {
      return res.status(503).json({
        success: false,
        error: {
          code: 'AUTHENTICATION_NOT_CONFIGURED',
          message: 'Authentication is not configured.'
        }
      });
    }

    try {
      authenticate(req, res, error => {
        if (error) return next(error);

        const userId = req.auth && req.auth.userId;

        if (!Number.isSafeInteger(userId) || userId <= 0) {
          return res.status(401).json({
            success: false,
            error: {
              code: 'UNAUTHENTICATED',
              message: 'Authentication is required.'
            }
          });
        }

        const user = db.prepare(`
          SELECT id, email, name, email_verified, status
          FROM users
          WHERE id = ?
        `).get(userId);

        if (!user || user.status !== 'active') {
          return res.status(401).json({
            success: false,
            error: {
              code: 'UNAUTHENTICATED',
              message: 'A valid active account is required.'
            }
          });
        }

        if (user.email_verified !== 1) {
          return res.status(403).json({
            success: false,
            error: {
              code: 'EMAIL_NOT_VERIFIED',
              message: 'Email verification is required.'
            }
          });
        }

        req.user = user;
        next();
      });
    } catch (error) {
      next(error);
    }
  }

  const router = express.Router();

  router.use(requireAuthenticatedUser);

  // Create a website for the authenticated and verified account.
  router.post('/websites', (req, res, next) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        throw new ApiError(400, 'INVALID_INPUT', 'A JSON request body is required.');
      }

      const website = createWebsite({
        userId: req.user.id,
        subdomain: req.body.subdomain,
        visibility: req.body.visibility === undefined
          ? 'public'
          : req.body.visibility
      });

      return res.status(201).json({
        success: true,
        website
      });
    } catch (error) {
      return next(error);
    }
  });

  // List only the authenticated user's websites.
  router.get('/websites', (req, res) => {
    const websites = websiteManagement.listWebsites(req.user.id);

    res.json({
      success: true,
      websites
    });
  });

  // Rename an owned website's subdomain.
  router.patch('/websites/:id/rename', (req, res, next) => {
    try {
      const websiteId = parseId(req.params.id, 'website ID');

      if (!req.body || typeof req.body !== 'object' ||
          Array.isArray(req.body) ||
          typeof req.body.subdomain !== 'string' ||
          Object.keys(req.body).length !== 1) {
        throw new ApiError(400, 'INVALID_INPUT', 'Provide only a subdomain string.');
      }

      const website = websiteManagement.renameWebsite(
        req.user.id,
        websiteId,
        req.body.subdomain
      );

      res.json({ success: true, website });
    } catch (error) {
      next(error);
    }
  });

  // Change visibility of an owned website.
  router.patch('/websites/:id/visibility', (req, res, next) => {
    try {
      const websiteId = parseId(req.params.id, 'website ID');

      if (!req.body || typeof req.body !== 'object' ||
          Array.isArray(req.body) ||
          !['public', 'private'].includes(req.body.visibility) ||
          Object.keys(req.body).length !== 1) {
        throw new ApiError(400, 'INVALID_INPUT', 'Visibility must be public or private.');
      }

      const website = websiteManagement.changeVisibility(
        req.user.id,
        websiteId,
        req.body.visibility
      );

      res.json({ success: true, website });
    } catch (error) {
      next(error);
    }
  });

  // List versions belonging to an owned website.
  router.get('/websites/:id/versions', (req, res) => {
    const websiteId = parseId(req.params.id, 'website ID');

    const versions = storage.listVersions(
      req.user.id,
      websiteId
    );

    res.json({
      success: true,
      websiteId,
      versions
    });
  });

  // Deploy a ZIP archive.
  router.post(
    '/websites/:id/deploy',
    upload.single('file'),
    async (req, res) => {
      const websiteId = parseId(req.params.id, 'website ID');

      if (!req.file) {
        throw new ApiError(
          400,
          'UPLOAD_REQUIRED',
          'Upload a ZIP file using the file field.'
        );
      }

      try {
        const result = await storage.deployZip({
          userId: req.user.id,
          websiteId,
          zipPath: req.file.path
        });

        res.status(201).json({
          success: true,
          deployment: result
        });
      } finally {
        await fs.promises.rm(req.file.path, {
          force: true
        }).catch(() => {});
      }
    }
  );

  // Restore a previous deployment.
  router.post(
    '/websites/:id/restore/:versionId',
    async (req, res) => {
      const websiteId = parseId(req.params.id, 'website ID');
      const versionId = parseId(req.params.versionId, 'version ID');

      const result = await storage.restoreVersion(
        req.user.id,
        websiteId,
        versionId
      );

      res.json({
        success: true,
        restoration: result
      });
    }
  );

  // Delete the website and all its deployment files.
  router.delete('/websites/:id', async (req, res) => {
    const websiteId = parseId(req.params.id, 'website ID');

    const result = await storage.deleteWebsiteWithFiles(
      req.user.id,
      websiteId
    );

    res.json({
      success: true,
      deletion: result
    });
  });

  app.use('/api', router);

  // Serve public customer websites on their wildcard subdomains.
  app.use(createWebsiteDelivery({
    db,
    sitesRoot: path.resolve(__dirname, '../data/sites')
  }));


  app.use((error, _req, res, _next) => {
    if (res.headersSent) return;

    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';

      return res.status(tooLarge ? 413 : 400).json({
        success: false,
        error: {
          code: tooLarge ? 'UPLOAD_SIZE_LIMIT' : error.code,
          message: tooLarge
            ? 'ZIP upload exceeds the 50 MB limit.'
            : 'Invalid upload request.'
        }
      });
    }

    if (error && error.status && error.code &&
        ['INVALID_EMAIL', 'OTP_COOLDOWN', 'INVALID_INPUT', 'NAME_REQUIRED', 'INVALID_NAME', 'INVALID_PHONE',
         'INVALID_OR_EXPIRED_CODE', 'ACCOUNT_SUSPENDED',
         'EMAIL_DELIVERY_NOT_CONFIGURED', 'EMAIL_DELIVERY_FAILED'].includes(error.code)) {
      return res.status(error.status).json({
        success: false,
        error: { code: error.code, message: error.message }
      });
    }

    if (error instanceof ApiError) {
      return res.status(error.status).json({
        success: false,
        error: {
          code: error.code,
          message: error.message
        }
      });
    }

    const code = error && error.code;
    const statusByCode = {
      WEBSITE_NOT_FOUND: 404,
      RENAME_COOLDOWN: 409,
      INVALID_VISIBILITY: 400,
      VERSION_NOT_FOUND: 404,
      RELEASE_NOT_FOUND: 404,
      INVALID_INPUT: 400,
      INVALID_SUBDOMAIN: 400,
      WEBSITE_LIMIT_REACHED: 409,
      INVALID_UPLOAD: 400,
      UPLOAD_SIZE_LIMIT: 413,
      EXTRACTED_SIZE_LIMIT: 413,
      USER_STORAGE_LIMIT: 413,
      EMAIL_NOT_VERIFIED: 403,
      USER_INACTIVE: 403,
      INDEX_HTML_REQUIRED: 400,
      UNSAFE_ZIP_PATH: 400,
      UNSAFE_ZIP_ENTRY: 400,
      ENCRYPTED_ZIP: 400,
      DUPLICATE_ZIP_PATH: 400,
      TOO_MANY_FILES: 400,
      INVALID_FILE_SIZE: 400
    };

    if (code && statusByCode[code]) {
      return res.status(statusByCode[code]).json({
        success: false,
        error: {
          code,
          message: error.message
        }
      });
    }

    console.error('HostKashmir API error:', error);

    res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected server error occurred.'
      }
    });
  });

  return app;
}

module.exports = {
  createApp,
  UPLOAD_DIR
};
