import { Routes } from '@angular/router';
import { unsavedChanges } from './core/unsaved';

import { authGuard, homeGuard, roleGuard, sectionGuard } from './core/auth';
import { senderGuard } from './core/sender-extension';

export const routes: Routes = [
  {
    path: '',
    pathMatch: 'full',
    title: 'Wuzie - Bulk WhatsApp messaging from your own number',
    loadComponent: () => import('./landing/landing').then((m) => m.Landing),
  },
  // The public blog: open to everyone, signed in or not (no guard), with the landing page's look (isBare in core/store.ts).
  {
    path: 'blog',
    title: 'Blog - Wuzie',
    loadComponent: () => import('./blog/blog-list').then((m) => m.BlogList),
  },
  {
    // No route title: the guide sets its own from its slug (blog-post.ts), and a route title would overwrite it.
    path: 'blog/:slug',
    loadComponent: () => import('./blog/blog-post').then((m) => m.BlogPost),
  },
  // The WhatsApp OTP API guide: public like the blog, so a business can send its developer one link.
  {
    path: 'docs/whatsapp-otp-api',
    title: 'WhatsApp OTP API - Wuzie',
    loadComponent: () => import('./otp/otp-docs').then((m) => m.OtpDocs),
  },
  {
    path: 'privacy-policy',
    title: 'Privacy policy - Wuzie',
    loadComponent: () => import('./legal/privacy').then((m) => m.Privacy),
  },
  {
    path: 'login',
    title: 'Sign in - Wuzie',
    loadComponent: () => import('./auth/login').then((m) => m.LoginView),
  },
  {
    path: 'home',
    title: 'Home - Wuzie',
    canActivate: [homeGuard],
    loadComponent: () => import('./home/home').then((m) => m.Home),
  },
  {
    path: 'whatsapp',
    title: 'WhatsApp - Wuzie',
    // Linking, adding and renaming numbers are admin-only on the server; an agent would only meet 403s.
    canActivate: [roleGuard('admin')],
    loadComponent: () => import('./whatsapp/whatsapp').then((m) => m.WhatsApp),
  },
  // The two pages this one replaced. A string redirect keeps the query, so an old ?channel= link still picks the number.
  { path: 'connection', redirectTo: 'whatsapp' },
  { path: 'channels', redirectTo: 'whatsapp' },
  {
    path: 'contacts',
    title: 'Contacts - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./contacts/contacts').then((m) => m.ContactsView),
  },
  {
    path: 'get-sender',
    title: 'Wuzie Sender - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./core/sender-install').then((m) => m.SenderInstallView),
  },
  {
    path: 'campaign',
    title: 'Messaging & Campaign - Wuzie',
    canActivate: [authGuard, senderGuard],
    loadComponent: () => import('./campaign/campaign').then((m) => m.CampaignView),
  },
  {
    path: 'campaigns',
    title: 'Campaigns - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./campaigns/campaigns-list').then((m) => m.CampaignsListView),
  },
  {
    path: 'campaigns/:id',
    title: 'Campaign - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./campaigns/campaign-detail').then((m) => m.CampaignDetailView),
  },
  {
    path: 'storage',
    title: 'Storage - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./storage/storage').then((m) => m.StorageView),
  },
  {
    path: 'auto-replies',
    title: 'Auto-Replies - Wuzie',
    canActivate: [authGuard],
    canDeactivate: [unsavedChanges],
    loadComponent: () => import('./auto-replies/auto-replies').then((m) => m.AutoRepliesView),
  },
  {
    path: 'templates',
    title: 'Templates - Wuzie',
    canActivate: [authGuard],
    canDeactivate: [unsavedChanges],
    loadComponent: () => import('./templates/templates').then((m) => m.TemplatesView),
  },
  {
    path: 'tickets',
    title: 'Tickets - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./tickets/tickets').then((m) => m.TicketsView),
  },
  {
    path: 'knowledge',
    title: 'FAQ - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./knowledge/knowledge').then((m) => m.KnowledgeView),
  },
  {
    path: 'payment-reminder',
    title: 'Payment Reminder - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./payment-reminder/payment-reminder').then((m) => m.PaymentReminderView),
  },
  {
    path: 'records/:type',
    title: 'Records - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./records/records').then((m) => m.RecordsView),
  },
  {
    path: 'workflows',
    title: 'Workflows - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./workflows/workflows').then((m) => m.WorkflowsView),
  },
  {
    path: 'catalog',
    title: 'WhatsApp Catalog - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./catalog/catalog-page').then((m) => m.CatalogPage),
  },
  {
    path: 'otp',
    title: 'WhatsApp OTP - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./otp/otp').then((m) => m.OtpView),
  },
  {
    path: 'developer',
    title: 'API & Webhooks - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./developer/developer').then((m) => m.DeveloperView),
  },
  {
    path: 'analytics',
    title: 'Analytics - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./analytics/analytics').then((m) => m.AnalyticsView),
  },
  {
    path: 'history',
    title: 'History - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./history/history').then((m) => m.HistoryView),
  },
  {
    path: 'school',
    title: 'School Assistant - Wuzie',
    canActivate: [authGuard],
    loadComponent: () => import('./school/school').then((m) => m.SchoolView),
  },
  {
    path: 'team',
    title: 'Team - Wuzie',
    canActivate: [roleGuard('admin')],
    loadComponent: () => import('./team/team').then((m) => m.TeamView),
  },
  {
    path: 'admin/tenants',
    title: 'Tenants - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('tenants')],
    loadComponent: () => import('./admin/tenants').then((m) => m.TenantsView),
  },
  {
    path: 'admin/leads',
    title: 'Leads - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('leads')],
    loadComponent: () => import('./admin/leads').then((m) => m.LeadsView),
  },
  {
    path: 'admin/plans',
    title: 'Plans & billing - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('plans')],
    loadComponent: () => import('./admin/plans').then((m) => m.PlansView),
  },
  {
    path: 'admin/payments',
    title: 'Payments - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('payments')],
    loadComponent: () => import('./admin/payments').then((m) => m.PaymentsView),
  },
  {
    path: 'admin/referrals',
    title: 'Referrals - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('referrals')],
    loadComponent: () => import('./admin/referrals').then((m) => m.ReferralsView),
  },
  {
    path: 'admin/wuzie',
    title: 'Wuzie WhatsApp - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('wuzie')],
    loadComponent: () => import('./admin/wuzie').then((m) => m.Wuzie),
  },
  {
    path: 'admin/usage',
    title: 'Usage - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('usage')],
    data: { kind: 'usage' },
    loadComponent: () => import('./admin/ops').then((m) => m.AdminOpsView),
  },
  {
    path: 'admin/health',
    title: 'Health - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('health')],
    data: { kind: 'health' },
    loadComponent: () => import('./admin/ops').then((m) => m.AdminOpsView),
  },
  {
    path: 'admin/audit-logs',
    title: 'Audit Logs - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('audit')],
    data: { kind: 'audit' },
    loadComponent: () => import('./admin/ops').then((m) => m.AdminOpsView),
  },
  // The Channels page is gone: every number shows on Health, and Service settings controls them.
  { path: 'admin/channels', redirectTo: 'admin/health' },
  {
    path: 'admin/number-collections',
    title: 'Number collections - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('number_collections')],
    loadComponent: () => import('./admin/number-collections').then((m) => m.NumberCollectionsView),
  },
  {
    path: 'admin/services/:service',
    title: 'Service settings - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('services')],
    loadComponent: () => import('./admin/service').then((m) => m.ServiceView),
  },
  {
    path: 'admin/settings',
    title: 'Roles & staff - Wuzie',
    canActivate: [roleGuard('super_admin'), sectionGuard('settings')],
    loadComponent: () => import('./admin/settings').then((m) => m.SettingsView),
  },
  { path: '**', redirectTo: 'home' },
];
