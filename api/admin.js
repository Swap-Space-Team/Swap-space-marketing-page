import { createClient } from '@supabase/supabase-js';
import { requireAdmin } from '../lib/verify-admin.js';
import { autoRegisterUser } from '../lib/auto-register.js';
import { handleAdminProperties } from '../lib/admin-properties.js';
import { handleAdminMetrics } from '../lib/admin-metrics.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// ── Service-role Supabase client ──────────────────────────────────────────────
function getSupabase() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

// ── Action handlers ───────────────────────────────────────────────────────────

async function approve(req, res) {
  const supabase = getSupabase();
  const { applicationId } = req.body;
  if (!applicationId) return res.status(400).json({ error: 'Missing applicationId' });

  const { data: application, error: fetchError } = await supabase
    .from('applications').select('*').eq('id', applicationId).single();
  if (fetchError || !application) return res.status(404).json({ error: 'Application not found' });
  if (!application.email) return res.status(400).json({ error: 'Application has no email address' });

  const { error: updateError } = await supabase
    .from('applications')
    .update({ application_status: 'Approved', approval_email_sent: true })
    .eq('id', applicationId);
  if (updateError) {
    console.error('Failed to update application status:', updateError);
    return res.status(500).json({ error: 'Failed to update application status' });
  }

  const register = await autoRegisterUser({
    email: application.email,
    name: application.name,
    telephone: application.phone,
  });

  if (register.notConfigured) {
    console.warn('BACKEND_URL or AUTO_REGISTER_API_KEY not set — skipping auto-register');
  } else if (!register.ok) {
    console.error('Auto-register failed:', register.timedOut ? 'timed out' : register.error);
    return res.status(200).json({ success: true, warning: 'Application approved but failed to register user on the platform. Please register them manually.' });
  } else {
    console.log(`Auto-register succeeded for ${application.email}`);
  }

  return res.status(200).json({ success: true, applicationId });
}

async function reject(req, res) {
  const supabase = getSupabase();
  const { applicationId } = req.body;
  if (!applicationId) return res.status(400).json({ error: 'Missing applicationId' });

  const { data: application, error: fetchError } = await supabase
    .from('applications').select('id, application_status').eq('id', applicationId).single();
  if (fetchError || !application) return res.status(404).json({ error: 'Application not found' });
  if (application.application_status === 'Approved') {
    return res.status(400).json({ error: 'Cannot reject an already approved application' });
  }

  const { error: updateError } = await supabase
    .from('applications').update({ application_status: 'Rejected' }).eq('id', applicationId);
  if (updateError) {
    console.error('Failed to reject application:', updateError);
    return res.status(500).json({ error: 'Failed to update application status' });
  }

  return res.status(200).json({ success: true, applicationId });
}

async function resendPhotos(req, res) {
  const RESEND_API_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_API_KEY) return res.status(500).json({ error: 'Email service not configured' });

  const supabase = getSupabase();
  const { applicationId } = req.body;
  if (!applicationId) return res.status(400).json({ error: 'Missing applicationId' });

  const { data: application, error: fetchError } = await supabase
    .from('applications').select('*').eq('id', applicationId).single();
  if (fetchError || !application) return res.status(404).json({ error: 'Application not found' });
  if (!application.email) return res.status(400).json({ error: 'Application has no email address' });

  const name = application.name || 'there';
  const emailHtml = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.7; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
  <p style="font-size: 16px;">Hi ${name},</p>
  <p>Thank you for applying to join SwapSpace.</p>
  <p>We've received your application successfully. To complete the review process, we just need a few photos of your home. Between 1 and 5 photos is sufficient, and they do not need to be professionally taken.</p>
  <p>Once these have been shared, our team will be able to complete the review.</p>
  <a href="https://www.swap-space.com/upload-images.html?recordId=${application.id}" style="display:inline-flex;align-items:center;width:fit-content;gap:6px;margin-top:12px;padding:12px 24px;background-color:#079455;color:#fff;font-size:14px;font-weight:400;font-family:'General Sans',sans-serif;text-decoration:none;border-radius:40px;">Submit images</a>
  <p>We are excited to see the rest of your home. Please let us know if you have any questions!</p>
  <p style="margin-top: 30px;">Warmly,<br><strong>The SwapSpace Team</strong></p>
  <hr style="border:none;border-top:1px solid #eee;margin:30px 0;">
  <p style="font-size:12px;color:#888;text-align:center;">SwapSpace Europe LTD<br>82a James Carter Road Mildenhall IP28 7DE, United Kingdom<br>©${new Date().getFullYear()} SwapSpace. All rights reserved.</p>
</body>
</html>`;

  try {
    const emailResponse = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'SwapSpace <hello@notifications.swap-space.com>',
        reply_to: 'hello@swap-space.com',
        to: application.email,
        subject: 'Share photos of your home to complete your SwapSpace application',
        html: emailHtml,
      }),
    });
    if (!emailResponse.ok) {
      const emailErr = await emailResponse.json();
      console.error('Resend error:', emailErr);
      return res.status(500).json({ error: 'Failed to send email' });
    }
    console.log(`Photo request email sent to ${application.email}`);
  } catch (emailError) {
    console.error('Email error:', emailError);
    return res.status(500).json({ error: 'Failed to send email' });
  }

  return res.status(200).json({ success: true, applicationId });
}

async function deleteApplication(req, res) {
  const supabase = getSupabase();
  const { applicationId } = req.body;
  if (!applicationId) return res.status(400).json({ error: 'Missing applicationId' });

  const { data: photos } = await supabase
    .from('application_photos').select('storage_path').eq('application_id', applicationId);

  if (photos && photos.length > 0) {
    const paths = photos.map(p => p.storage_path);
    const { error: storageError } = await supabase.storage.from('application-photos').remove(paths);
    if (storageError) console.error('[delete-application] Storage delete error:', storageError.message);
  }

  const { error: dbError } = await supabase.from('applications').delete().eq('id', applicationId);
  if (dbError) return res.status(500).json({ error: dbError.message });

  return res.status(200).json({ success: true });
}

async function deletePhoto(req, res) {
  const supabase = getSupabase();
  const { photoId, storagePath } = req.body;
  if (!photoId || !storagePath) return res.status(400).json({ error: 'Missing photoId or storagePath' });

  const { error: storageError } = await supabase.storage.from('application-photos').remove([storagePath]);
  if (storageError) console.error('[delete-photo] Storage delete error:', storageError.message);

  const { error: dbError } = await supabase.from('application_photos').delete().eq('id', photoId);
  if (dbError) return res.status(500).json({ error: dbError.message });

  return res.status(200).json({ success: true });
}

async function calculatorLeads(req, res) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('calculator_leads')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) {
    console.error('calculator-leads fetch error:', error);
    return res.status(500).json({ error: 'Failed to fetch calculator leads' });
  }
  return res.status(200).json(data || []);
}

// ── Router ────────────────────────────────────────────────────────────────────

// The onboarding funnel past manual approval. A poll of the platform backend can
// only ever advance a row along this ladder — it must never override a human
// decision (Rejected) or an earlier funnel stage (Photos*), so only these
// statuses are eligible to be updated by check-onboarding-status.
// Statuses a poll result is allowed to overwrite. 'Completed' is the legacy label
// this ladder replaced — rows still carrying it need to be re-graded. Everything
// else (Pending, Photos*, Rejected) is a human decision the poll must not touch,
// even though we now ask the backend about every applicant.
// 'Welcome Sent' is another legacy post-approval label no code writes any more, but
// two rows still carry it — without it here they could never leave that dead end.
const ONBOARDING_STATUSES = ['Approved', 'Welcome Sent', 'Completed', 'Registered', 'Listing Started', 'Listing Completed'];

// The backend echoes emails lower-cased, but our stored emails keep the case the
// applicant typed — so we match case-insensitively with ilike. Escape ilike's
// wildcards (% _) and its escape char (\) first, since '_' is valid in an email
// local-part and would otherwise match any character.
function ilikeExact(value) {
  return String(value).replace(/[\\%_]/g, m => '\\' + m);
}

// Maps the backend's raw onboarding signal to our coarse application_status.
// Returns null when there's nothing to say — the row keeps its status and we only
// refresh the raw columns.
//
// listingStatus is authoritative and checked FIRST. passwordChanged means the user
// reset the password we emailed them, which is not the same as having used the
// platform: plenty of hosts sign in with the emailed password, never reset it, and
// go on to publish a listing. Gating listing progress behind that flag left users
// with live properties stuck on 'Approved'. passwordChanged now only decides the
// bottom rung — whether someone with no listing has logged in at all.
function mapOnboardingStatus(r) {
  if (!r?.found) return null;
  if (r.listingStatus === 'completed') return 'Listing Completed';
  if (r.listingStatus === 'started')   return 'Listing Started';
  if (r.listingCount > 0)              return 'Listing Started'; // has listings, status unrecognised
  return r.passwordChanged ? 'Registered' : null;
}

// Has the applicant demonstrably used the platform? Same reasoning as above — a
// listing proves it just as well as a password reset does.
function hasEngaged(r) {
  return !!r?.found && (r.passwordChanged === true || r.listingStatus === 'started' || r.listingStatus === 'completed' || r.listingCount > 0);
}

async function checkOnboardingStatus(req, res) {
  const { emails } = req.body;
  if (!Array.isArray(emails) || emails.length === 0) {
    return res.status(400).json({ error: 'Missing or empty emails array' });
  }

  const BACKEND_URL = process.env.BACKEND_URL;
  const AUTO_REGISTER_API_KEY = process.env.AUTO_REGISTER_API_KEY;
  if (!BACKEND_URL || !AUTO_REGISTER_API_KEY) {
    return res.status(500).json({ error: 'Backend not configured' });
  }

  let results;
  try {
    const backendRes = await fetch(`${BACKEND_URL}/api/internal/onboarding-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-API-Key': AUTO_REGISTER_API_KEY },
      body: JSON.stringify(emails),
    });
    if (!backendRes.ok) {
      const err = await backendRes.json().catch(() => ({}));
      console.error('onboarding-status backend error:', err);
      return res.status(502).json({ error: 'Backend request failed' });
    }
    results = await backendRes.json();
  } catch (err) {
    console.error('onboarding-status fetch error:', err);
    return res.status(502).json({ error: 'Could not reach backend' });
  }

  if (!Array.isArray(results)) {
    console.error('onboarding-status: unexpected backend payload', results);
    return res.status(502).json({ error: 'Unexpected response from backend' });
  }

  const supabase = getSupabase();
  const nowIso = new Date().toISOString();

  // Persist per-row: the raw signal always, the mapped status only when the row
  // is still in the onboarding funnel. Backend echoes emails lower-cased, so match
  // case-insensitively via ilike.
  //
  // Every outcome below is read back from the write via .select(), never inferred
  // from the backend payload. An update whose filters match no row succeeds with
  // zero rows, so reporting "advanced" off the payload claimed success for writes
  // that silently did nothing — which is exactly how the funnel looked correct in
  // the UI while the database never moved.
  const applied = await Promise.all(results.map(async (r) => {
    if (!r?.email) return null;

    const update = {
      listing_status: r.listingStatus ?? null,
      listing_count: Number.isInteger(r.listingCount) ? r.listingCount : 0,
      listing_status_checked_at: nowIso,
    };
    const mapped = mapOnboardingStatus(r);
    if (mapped) update.application_status = mapped;

    const { data, error } = await supabase
      .from('applications')
      .update(update)
      .ilike('email', ilikeExact(r.email))
      .in('application_status', ONBOARDING_STATUSES)
      .select('id, application_status');

    if (error) {
      console.error(`Failed to update onboarding status for ${r.email}:`, error);
      return { email: r.email, rowsUpdated: 0, status: null, error: error.message };
    }

    // Stamp the first-seen engagement time once, without clobbering it on later polls.
    if (hasEngaged(r)) {
      const { error: loginErr } = await supabase
        .from('applications')
        .update({ logged_in_at: nowIso })
        .ilike('email', ilikeExact(r.email))
        .is('logged_in_at', null);
      if (loginErr) console.error(`Failed to stamp logged_in_at for ${r.email}:`, loginErr);
    }

    const rowsUpdated = data?.length || 0;
    return {
      email: r.email,
      rowsUpdated,
      // The status actually stored, read back from the row — null when the write
      // matched nothing (status outside the funnel) or carried no status change.
      status: rowsUpdated && mapped ? data[0].application_status : null,
      listingStatus: update.listing_status,
      listingCount: update.listing_count,
    };
  }));

  const written = applied.filter(Boolean);
  const counts = { Registered: 0, 'Listing Started': 0, 'Listing Completed': 0 };
  written.forEach(w => { if (w.status) counts[w.status] = (counts[w.status] || 0) + 1; });

  const advancedCount = written.filter(w => w.status).length;
  const skippedCount = written.filter(w => !w.rowsUpdated).length;
  const errorCount = written.filter(w => w.error).length;
  if (skippedCount || errorCount) {
    console.warn(`onboarding-status: ${skippedCount} row(s) matched nothing, ${errorCount} write error(s)`);
  }

  return res.status(200).json({ results, applied: written, counts, advancedCount, skippedCount, errorCount });
}

async function resendWelcomeEmail(req, res) {
  const { emails } = req.body;
  if (!Array.isArray(emails) || emails.length === 0) {
    return res.status(400).json({ error: 'Missing or empty emails array' });
  }

  const BACKEND_URL = process.env.BACKEND_URL;
  const AUTO_REGISTER_API_KEY = process.env.AUTO_REGISTER_API_KEY;
  if (!BACKEND_URL || !AUTO_REGISTER_API_KEY) {
    return res.status(500).json({ error: 'Backend not configured' });
  }

  try {
    const backendRes = await fetch(`${BACKEND_URL}/api/internal/resend-welcome-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-API-Key': AUTO_REGISTER_API_KEY },
      body: JSON.stringify(emails),
    });
    if (!backendRes.ok) {
      const err = await backendRes.json().catch(() => ({}));
      console.error('resend-welcome-email backend error:', err);
      return res.status(502).json({ error: 'Backend request failed' });
    }
    const summary = await backendRes.json();
    return res.status(200).json(summary);
  } catch (err) {
    console.error('resend-welcome-email fetch error:', err);
    return res.status(502).json({ error: 'Could not reach backend' });
  }
}

async function resendApprovalEmail(req, res) {
  const { applicationId } = req.body;
  if (!applicationId) return res.status(400).json({ error: 'Missing applicationId' });

  const supabase = getSupabase();
  const { data: application, error: fetchError } = await supabase
    .from('applications').select('email, application_status').eq('id', applicationId).single();
  if (fetchError || !application) return res.status(404).json({ error: 'Application not found' });
  if (application.application_status !== 'Approved') {
    return res.status(400).json({ error: 'Can only resend approval email for Approved applications' });
  }
  if (!application.email) return res.status(400).json({ error: 'Application has no email address' });

  const BACKEND_URL = process.env.BACKEND_URL;
  const AUTO_REGISTER_API_KEY = process.env.AUTO_REGISTER_API_KEY;
  if (!BACKEND_URL || !AUTO_REGISTER_API_KEY) {
    return res.status(500).json({ error: 'Backend not configured' });
  }

  try {
    const backendRes = await fetch(`${BACKEND_URL}/api/internal/resend-welcome-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-API-Key': AUTO_REGISTER_API_KEY },
      body: JSON.stringify([application.email]),
    });
    if (!backendRes.ok) {
      const err = await backendRes.json().catch(() => ({}));
      console.error('resend-approval-email backend error:', err);
      return res.status(502).json({ error: 'Backend request failed' });
    }
    const summary = await backendRes.json();
    // summary: { sent, skipped, notFound }
    if (summary.skipped?.includes(application.email)) {
      return res.status(200).json({ success: true, status: 'skipped', message: 'User has already set up their account — no email was sent.' });
    }
    if (summary.notFound?.includes(application.email)) {
      return res.status(200).json({ success: false, status: 'notFound', message: 'No platform account found for this email address.' });
    }
    return res.status(200).json({ success: true, status: 'sent', message: 'Approval email resent successfully.' });
  } catch (err) {
    console.error('resend-approval-email fetch error:', err);
    return res.status(502).json({ error: 'Could not reach backend' });
  }
}

// Triggers the platform's standard "forgot password" email on a user's behalf.
// The backend's public /auth/initiate-password-reset endpoint already does the
// work (token + email to APP_URL/password-reset); we only call it server-side,
// behind the admin gate, for applicants who should have a platform account.
async function sendPasswordReset(req, res, admin) {
  const { applicationId } = req.body;
  if (!applicationId) return res.status(400).json({ error: 'Missing applicationId' });

  const supabase = getSupabase();
  const { data: application, error: fetchError } = await supabase
    .from('applications').select('email, application_status').eq('id', applicationId).single();
  if (fetchError || !application) return res.status(404).json({ error: 'Application not found' });
  if (!application.email) return res.status(400).json({ error: 'Application has no email address' });
  if (!ONBOARDING_STATUSES.includes(application.application_status)) {
    return res.status(400).json({ error: 'Password resets are only available for approved applicants with a platform account' });
  }

  const BACKEND_URL = process.env.BACKEND_URL;
  if (!BACKEND_URL) return res.status(500).json({ error: 'Backend not configured' });

  // The backend stores emails lower-cased; applicants may have typed mixed case.
  const email = application.email.trim().toLowerCase();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const backendRes = await fetch(`${BACKEND_URL}/api/v1/auth/initiate-password-reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
      signal: controller.signal,
    });

    if (backendRes.ok) {
      console.log(`Password reset email triggered by ${admin?.email || 'unknown admin'} for ${email}`);
      return res.status(200).json({ success: true, status: 'sent', message: 'Password reset email sent.' });
    }

    const err = await backendRes.json().catch(() => ({}));
    if (backendRes.status === 404) {
      return res.status(200).json({ success: false, status: 'notFound', message: 'No platform account found for this email address.' });
    }
    if (backendRes.status === 400) {
      return res.status(200).json({ success: false, status: 'disabled', message: err.message || err.error || 'This account is disabled.' });
    }
    console.error('send-password-reset backend error:', backendRes.status, err);
    return res.status(502).json({ error: 'Backend request failed' });
  } catch (err) {
    if (err?.name === 'AbortError') return res.status(502).json({ error: 'Backend timed out' });
    console.error('send-password-reset fetch error:', err);
    return res.status(502).json({ error: 'Could not reach backend' });
  } finally {
    clearTimeout(timer);
  }
}

const POST_ACTIONS = { 'send-password-reset': sendPasswordReset, approve, reject, 'resend-photos': resendPhotos, 'delete-application': deleteApplication, 'delete-photo': deletePhoto, 'check-onboarding-status': checkOnboardingStatus, 'check-password-status': checkOnboardingStatus, 'resend-welcome-email': resendWelcomeEmail, 'resend-approval-email': resendApprovalEmail };
const GET_ACTIONS  = { 'calculator-leads': calculatorLeads };

export default async function handler(req, res) {
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));

  if (req.method === 'OPTIONS') return res.status(200).end();

  const action = req.query.action;
  const user = await requireAdmin(req, res);
  if (!user) return;

  // Property moderation lives here, not in its own api/ file, to stay within
  // the Vercel Hobby plan's 12-function limit. See lib/admin-properties.js.
  if (req.query.resource === 'properties') {
    return handleAdminProperties(req, res, user);
  }
  if (req.query.resource === 'metrics') {
    return handleAdminMetrics(req, res);
  }

  let fn;
  if (req.method === 'POST') {
    fn = POST_ACTIONS[action];
  } else if (req.method === 'GET') {
    fn = GET_ACTIONS[action];
  }

  if (!fn) return res.status(405).json({ error: 'Method not allowed or unknown action' });

  try {
    return await fn(req, res, user);
  } catch (error) {
    console.error(`Admin [${action}] error:`, error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
