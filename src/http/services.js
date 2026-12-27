// Everything that works on one database. The site has one set, and each demo copy has its own.
const { createAppointmentService } = require('../services/appointment-service');
const { createAuthService } = require('../services/auth-service');
const { createAccountService } = require('../services/account-service');
const { createPasswordResetService } = require('../services/password-reset-service');
const { createGoogleOAuthService } = require('../services/google-oauth-service');
const { createHousekeepingService } = require('../services/housekeeping-service');
const { createMfaService } = require('../services/mfa-service');
const { createInsightsService } = require('../services/insights-service');
const { createInboxService } = require('../services/inbox-service');
const { formatClinicDateTime } = require('../domain/clinic-time');
const { createAuditService } = require('../services/audit-service');
const { createUnconfiguredPasswordResetAdapter, createResendPasswordResetAdapter } = require('../notifications/password-reset-adapter');

function createServices({ db, config, logger, options = {} }) {
  const auth = createAuthService(db, config);
  const passwordResetAdapter = options.passwordResetAdapter || (config.emailEnabled
    ? createResendPasswordResetAdapter({ apiKey: config.resendApiKey, from: config.emailFrom })
    : createUnconfiguredPasswordResetAdapter({ logger }));
  const routesConfig = { ...config, emailEnabled: passwordResetAdapter.configured ?? config.emailEnabled };
  const accounts = createAccountService({ db, auth, protectedEmails: config.demoProtectedEmails });
  const googleOAuth = createGoogleOAuthService({ db, config, oauthClientFactory: options.oauthClientFactory });
  const passwordResets = createPasswordResetService({
    db,
    adapter: passwordResetAdapter,
    reportDeliveryFailure: () => logger.warn({ component: 'password-reset' }, 'password reset delivery adapter failed'),
  });
  const appointments = createAppointmentService(db, { clinicTimeZone: config.clinicTimeZone, slotMinutes: config.slotMinutes });
  const housekeeping = createHousekeepingService(db);
  const mfa = createMfaService({ db, config, now: options.now });
  const insights = createInsightsService(db, { clinicTimeZone: config.clinicTimeZone, slotMinutes: config.slotMinutes, now: options.now });
  const audit = createAuditService(db);
  const inbox = createInboxService(db, { formatDateTime: (value) => formatClinicDateTime(value, config.clinicTimeZone) });
  return { auth, accounts, passwordResets, googleOAuth, appointments, housekeeping, mfa, insights, audit, inbox, routesConfig };
}

module.exports = { createServices };
