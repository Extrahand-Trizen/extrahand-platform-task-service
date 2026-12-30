# ExtraHand Task Service

The Task Service manages marketplace tasks and service bookings from discovery through assignment, work tracking, completion and review. It exposes an Express API under `/api/v1` and shares its HTTP server with Socket.IO.

## Features and workflows

| Workflow | What the service handles |
| --- | --- |
| Post and compare | Customers post tasks, discover nearby work, compare applications, negotiate offers and revise budgets. Task views include posted work, partner leads and the recycle bin. |
| Book Now | Customers browse categories, services, variants and add-ons. Location availability, SKU pricing, slot rules and partner capacity feed booking and dispatch. The service tracks booking orders and items and receives payment callbacks. |
| Partner operations | Partners receive offers, respond to leads, share journey progress and update live location. Assignment management supports operational intervention and assignment history. Quick Commerce callbacks notify eligible partners about orders. |
| Work and completion | Start verification, completion proofs, approval and revision requests track work on a task. Consultation assessments, quotations and project execution support work that needs a separate scope and price. |
| Recurring work | Plans generate individual visits. Visit APIs cover scheduling, rescheduling and payment quotes, capture and refund callbacks. |
| Community and support | Questions, follows, reports, reviews, ratings, uploads and the booking assistant support customers and partners throughout the job. |
| Platform operations | Catalog administration manages content, promotions, location coverage and pricing. Analytics, profile statistics and account-deletion checks serve other platform components. |

## Architecture

[Server startup](src/server.ts) connects to MongoDB when configured, seeds the personal-assistant catalog, initializes integration clients and starts the schedulers and OTP notification queue. Redis initialization is best-effort. Express and Socket.IO then begin serving on the configured port.

| Layer | Responsibility |
| --- | --- |
| [HTTP app](src/app.ts) and [routes](src/routes/index.ts) | Parse and sanitize requests, serve local files under `/uploads`, apply authentication middleware, dispatch controllers and handle errors. |
| [Controllers](src/controllers) and [services](src/services) | Controllers translate HTTP input into domain operations. Services implement booking, matching, assignment, cancellation, settlement-related callbacks and notifications. |
| [Repositories](src/repositories) and [models](src/models) | Mongoose models persist tasks, applications, bookings, catalog records, assignments, visits and reviews in MongoDB. Repositories encapsulate selected queries. Quick Commerce has a separate [database configuration](src/config/qcDatabase.ts). |
| [Integrations](src/clients) and [file storage](src/utils/storage) | Clients connect to user, notification, email, WhatsApp and SMS services. The [payment client](src/services/PaymentClient.ts) handles payment-service calls. Upload storage implementations include local disk, S3 and MinIO. |
| [Schedulers](src/schedulers) | Background jobs process reminders, upcoming work, application follow-ups, recurring visits and Book Now offers. |
| [Socket handlers](src/socket/socketHandlers.ts) | Clients subscribe and unsubscribe with `task:join`, `task:leave`, `book-now:join` and `book-now:leave`. Partners send live positions with `partner:location-update`. |

## Local development

Use Node.js 20.19 or later. From this service directory, install dependencies with `npm install`. For a new environment, copy [.env.example](.env.example) to `.env` and configure the services used by your workflow.

| Setting | Purpose |
| --- | --- |
| `PORT`, `NODE_ENV` | Default to port 4002 and development mode. |
| `MONGODB_URI`, `MONGODB_DB` | Primary database for persisted operations. `QC_MONGODB_URI` and `QC_MONGODB_DB` configure Quick Commerce access. |
| `SERVICE_AUTH_TOKEN` | Shared credential for gateway and service-to-service calls. |
| Firebase credentials | Required in production. See the [configuration schema](src/config/env.ts) for credential sources, service URLs and integration settings. |

Run `npm run dev` for development or `npm run build` followed by `npm start` for the compiled service. Check `GET http://localhost:4002/api/v1/health` for process liveness. Run `npm test` for the default suite. [package.json](package.json) also lists targeted tests, catalog maintenance commands and recurring-visit migration tools. Container deployment uses the [Dockerfile](Dockerfile) and [CapRover definition](captain-definition).

## HTTP endpoint reference

Prefix every path below with `/api/v1`. Parameters beginning with `:` represent values supplied by the caller. Each section links to the route definitions for middleware, upload fields and controller bindings.

Health is unauthenticated. Internal callbacks, stats and catalog routes are mounted before the gateway middleware and use service authentication. The remaining routers pass through [gateway authentication](src/middleware/gatewayAuth.ts), which checks `X-Service-Auth` and can attach user and profile context from forwarded headers. Individual routes can additionally require user authentication. Reminder test handlers are intended for development.


### Health and platform integrations

[Route definitions](src/routes/index.ts)

| Method | Path |
| --- | --- |
| GET | `/health` |
| POST | `/bookings/internal/payment-captured` |
| POST | `/bookings/internal/first-booking-eligible` |
| POST | `/recurring/internal/visit-payment-captured` |
| POST | `/recurring/internal/visit-payment-refunded` |
| POST | `/recurring/internal/visit-payment-quote` |
| GET | `/admin/assignment-history/:taskId` |
| POST | `/qc/internal/notify-available` |
| POST | `/qc/internal/notify-partner` |
| POST | `/qc/internal/auto-assign` |
| POST | `/book-now/internal/partner-service-area-changed` |
| GET | `/catalog/areas/check` |
| DELETE | `/cascade-delete/user/:uid/open-tasks` |
| DELETE | `/cascade-delete/user/:uid` |
| GET | `/cascade-delete/user/:uid/account-deletion-preview` |
| DELETE | `/cascade-delete/user/:uid/account-deletion` |
| GET | `/cascade-delete/user/:uid/active-blockers` |
| GET | `/cascade-delete/user/:uid/tasks-diagnostic` |

### Stats

[Route definitions](src/routes/stats.ts)

| Method | Path |
| --- | --- |
| GET | `/stats/users/:profileId` |

### Catalog

[Route definitions](src/routes/catalog.ts)

| Method | Path |
| --- | --- |
| GET | `/catalog/internal/book-now/location-availability` |
| POST | `/catalog/internal/book-now/location-availability/:type/:id` |
| DELETE | `/catalog/internal/book-now/location-availability/:type/:id` |
| GET | `/catalog/internal/services` |
| POST | `/catalog/internal/services` |
| PATCH | `/catalog/internal/services/:id/status` |
| PATCH | `/catalog/internal/services/:id` |
| PATCH | `/catalog/internal/services/:id/image` |
| PATCH | `/catalog/internal/services/:id/offer` |
| GET | `/catalog/internal/skus/content` |
| POST | `/catalog/internal/skus/content` |
| PATCH | `/catalog/internal/skus/content/:id` |
| DELETE | `/catalog/internal/skus/content/:id` |
| GET | `/catalog/internal/home-promotions` |
| POST | `/catalog/internal/home-promotions` |
| PATCH | `/catalog/internal/home-promotions/:id` |
| GET | `/catalog/home-promotions` |
| GET | `/catalog/home-categories` |
| GET | `/catalog/internal/skus/operational` |
| PATCH | `/catalog/internal/skus/operational/:id/offer` |
| GET | `/catalog/internal/categories/content` |
| POST | `/catalog/internal/categories/content` |
| PATCH | `/catalog/internal/categories/content/:id` |
| GET | `/catalog/internal/hub-sections` |
| POST | `/catalog/internal/hub-sections` |
| PATCH | `/catalog/internal/hub-sections/:id` |
| GET | `/catalog/internal/help-support/:variant` |
| PUT | `/catalog/internal/help-support/:variant/:categoryKey` |
| PATCH | `/catalog/internal/help-support/:id` |
| POST | `/catalog/internal/location-pricing/ensure-canonical-location` |
| GET | `/catalog/internal/location-pricing/locations` |
| POST | `/catalog/internal/location-pricing/locations/:type` |
| PATCH | `/catalog/internal/location-pricing/locations/:type/:id` |
| POST | `/catalog/internal/location-pricing/locations/:type/:id/activate` |
| POST | `/catalog/internal/location-pricing/locations/:type/:id/deactivate` |
| GET | `/catalog/internal/location-pricing/hourly-skus` |
| GET | `/catalog/internal/location-pricing/categories` |
| PATCH | `/catalog/internal/location-pricing/categories/:id/min-order-value` |
| GET | `/catalog/internal/location-pricing/skus` |
| GET | `/catalog/internal/location-pricing/hourly-prices` |
| POST | `/catalog/internal/location-pricing/hourly-prices` |
| PATCH | `/catalog/internal/location-pricing/hourly-prices/:id` |
| PATCH | `/catalog/internal/location-pricing/skus/:id/global-price` |
| POST | `/catalog/internal/location-pricing/hourly-prices/resolve` |
| POST | `/catalog/internal/location-pricing/resolve-address` |
| GET | `/catalog/internal/location-pricing/hourly-availability` |
| POST | `/catalog/internal/location-pricing/hourly-availability/:type/:id/toggle` |
| PATCH | `/catalog/internal/location-pricing/hourly-availability/:type/:id/slot-settings` |
| GET | `/catalog/internal/location-pricing/post-compare-availability/areas` |
| POST | `/catalog/internal/location-pricing/post-compare-availability/areas/:areaId/toggle` |
| GET | `/catalog/categories` |
| GET | `/catalog/book-now/availability` |
| GET | `/catalog/book-now/hub` |
| POST | `/catalog/book-now/location-quote` |
| GET | `/catalog/categories/hourly-helper/diagnostic` |
| GET | `/catalog/categories/:slug/packages` |
| GET | `/catalog/categories/:slug/content` |
| GET | `/catalog/categories/:slug` |
| GET | `/catalog/skus/content/resolve` |
| GET | `/catalog/skus/:skuSlug` |
| GET | `/catalog/skus/:skuSlug/content` |
| GET | `/catalog/help-support/:variant` |
| GET | `/catalog/help-support/:variant/:categoryKey` |
| GET | `/catalog/areas` |
| GET | `/catalog/banners` |
| GET | `/catalog/internal/banners` |
| GET | `/catalog/internal/banners/:id` |
| POST | `/catalog/internal/banners` |
| PATCH | `/catalog/internal/banners/:id` |
| DELETE | `/catalog/internal/banners/:id` |
| POST | `/catalog/internal/banners/reorder` |

### Tasks

[Route definitions](src/routes/tasks.ts)

| Method | Path |
| --- | --- |
| GET | `/tasks` |
| POST | `/tasks` |
| POST | `/tasks/batch` |
| GET | `/tasks/recycle-bin` |
| GET | `/tasks/nearby` |
| GET | `/tasks/my-tasks` |
| GET | `/tasks/my` |
| GET | `/tasks/count/open` |
| GET | `/tasks/:id/tracking-bundle` |
| GET | `/tasks/:id/my-application` |
| POST | `/tasks/:id/accept` |
| POST | `/tasks/:id/reject` |
| POST | `/tasks/:id/dispatch/notify-stage` |
| GET | `/tasks/:id/dispatch-preview` |
| POST | `/tasks/:id/dispatch/start` |
| PATCH | `/tasks/:id/dispatch/selection` |
| GET | `/tasks/:id/reschedule/eligibility` |
| GET | `/tasks/:id/reschedule/slots` |
| POST | `/tasks/:id/reschedule` |
| GET | `/tasks/:id/consultation-flow` |
| POST | `/tasks/:id/consultation/assessment` |
| POST | `/tasks/:id/consultation/quotation` |
| POST | `/tasks/:id/consultation/quotation/:quotationId/accept` |
| POST | `/tasks/:id/consultation/quotation/:quotationId/reject` |
| GET | `/tasks/:id/project-execution` |
| POST | `/tasks/:id/project-execution/start-day` |
| POST | `/tasks/:id/project-execution/complete-day` |
| POST | `/tasks/:id/project-execution/complete` |
| GET | `/tasks/:id` |
| PUT | `/tasks/:id` |
| DELETE | `/tasks/:id` |
| POST | `/tasks/:id/restore` |
| DELETE | `/tasks/:id/permanent` |
| PATCH | `/tasks/:id/status` |
| POST | `/tasks/:id/start-otp/send` |
| POST | `/tasks/:id/start-otp/resend` |
| POST | `/tasks/:id/start-otp/verify` |
| GET | `/tasks/:id/start-otp` |
| POST | `/tasks/:id/execution-phase/arrived` |
| POST | `/tasks/:id/submit-proof` |
| POST | `/tasks/:id/request-changes` |
| POST | `/tasks/:id/additional-quote-request` |
| GET | `/tasks/:id/additional-quote-requests` |
| GET | `/tasks/:id/additional-quote-request/active` |
| POST | `/tasks/:id/additional-quote-request/:requestId/accept` |
| POST | `/tasks/:id/additional-quote-request/:requestId/reject` |
| POST | `/tasks/:id/additional-quote-request/:requestId/withdraw` |
| GET | `/tasks/:id/recurring/visits` |
| POST | `/tasks/:id/recurring/visits/:visitId/confirm-payment` |
| POST | `/tasks/:id/recurring/visits/:visitId/skip` |
| POST | `/tasks/:id/recurring/visits/:visitId/cancel` |
| POST | `/tasks/:id/recurring/plan/end` |
| POST | `/tasks/:id/recurring/plan/resume` |
| POST | `/tasks/:id/recurring/plan/open-next-payment` |
| POST | `/tasks/:id/recurring/visits/:visitId/reschedule` |
| POST | `/tasks/:id/recurring/visits/:visitId/reschedule/request` |
| POST | `/tasks/:id/recurring/visits/:visitId/reschedule/respond` |
| POST | `/tasks/:id/recurring/visits/:visitId/cancel/request` |
| POST | `/tasks/:id/recurring/visits/:visitId/cancel/respond` |
| POST | `/tasks/:id/recurring/plan/pause` |
| POST | `/tasks/:id/recurring/plan/leave` |
| POST | `/tasks/:taskId/revise-budget` |

### Applications

[Route definitions](src/routes/applications.ts)

| Method | Path |
| --- | --- |
| GET | `/applications` |
| POST | `/applications` |
| GET | `/applications/:id` |
| PUT | `/applications/:id` |
| PATCH | `/applications/:id` |
| POST | `/applications/:id/negotiate` |
| POST | `/applications/:id/accept` |
| POST | `/applications/:id/reject` |
| POST | `/applications/:id/withdraw-pending` |
| POST | `/applications/:id/withdraw-accepted` |
| DELETE | `/applications/:id` |
| POST | `/applications/:id/respond-to-revision` |

### Reviews

[Route definitions](src/routes/reviews.ts)

| Method | Path |
| --- | --- |
| GET | `/reviews/service-summary` |
| GET | `/reviews/service-reviews` |
| POST | `/reviews` |
| GET | `/reviews/task/:taskId` |
| GET | `/reviews/user/:userId` |
| POST | `/reviews/:id/vote` |

### Completion

[Route definitions](src/routes/completion.ts)

| Method | Path |
| --- | --- |
| POST | `/tasks/:taskId/complete` |
| POST | `/tasks/:taskId/approve-completion` |
| POST | `/tasks/:taskId/reject-completion` |

### Questions

[Route definitions](src/routes/questions.ts)

| Method | Path |
| --- | --- |
| POST | `/tasks/:taskId/questions` |
| GET | `/tasks/:taskId/questions` |
| POST | `/tasks/:taskId/questions/:questionId/answer` |
| DELETE | `/tasks/:taskId/questions/:questionId` |

### Follows

[Route definitions](src/routes/follows.ts)

| Method | Path |
| --- | --- |
| POST | `/tasks/:taskId/follow` |
| DELETE | `/tasks/:taskId/follow` |
| GET | `/tasks/:taskId/follow` |
| GET | `/tasks/followed` |

### Reports

[Route definitions](src/routes/reports.ts)

| Method | Path |
| --- | --- |
| POST | `/tasks/:taskId/report` |
| GET | `/tasks/:taskId/reports` |

### Matches

[Route definitions](src/routes/matches.ts)

| Method | Path |
| --- | --- |
| GET | `/matches/tasks/:taskId/candidates` |

### Uploads

[Route definitions](src/routes/uploads.ts)

| Method | Path |
| --- | --- |
| GET | `/uploads/health` |
| POST | `/uploads/task-image` |
| POST | `/uploads/completion-proof/:taskId` |
| POST | `/uploads/completion-proof/:taskId/multiple` |
| DELETE | `/uploads/completion-proof/:taskId` |

### Reminder diagnostics

[Route definitions](src/routes/test-reminders.ts)

| Method | Path |
| --- | --- |
| POST | `/test/reminders/trigger` |
| POST | `/test/reminders/reset-task-phase` |

### Analytics

[Route definitions](src/routes/analytics.ts)

| Method | Path |
| --- | --- |
| GET | `/analytics/categories/breakdown` |
| GET | `/analytics/categories/performance` |
| GET | `/analytics/tasks/cancellations` |
| GET | `/analytics/posters/summary` |
| GET | `/analytics/posters/:requesterId` |
| GET | `/analytics/users/:profileId` |

### Bookings

[Route definitions](src/routes/bookings.ts)

| Method | Path |
| --- | --- |
| GET | `/bookings/internal/refund-follow-ups` |
| PATCH | `/bookings/internal/refund-follow-ups/:id/status` |
| GET | `/bookings/internal/operations/slot-availability` |
| POST | `/bookings/internal/operations` |
| POST | `/bookings/internal/operations/:orderId/payment` |
| POST | `/bookings/internal/operations/:orderId/payment/check` |
| POST | `/bookings` |
| GET | `/bookings/mine` |
| GET | `/bookings/maintenance-packages/mine` |
| POST | `/bookings/maintenance-packages/:orderId/visits/:itemId/schedule` |
| POST | `/bookings/maintenance-packages/:orderId/visits/:itemId/reschedule` |
| POST | `/bookings/maintenance-packages/:orderId/groups/:packageGroupId/cancel` |
| GET | `/bookings/refund-follow-ups/mine` |
| GET | `/bookings/slot-availability` |
| GET | `/bookings/hourly-helper-availability` |
| GET | `/bookings/by-task/:taskId` |
| GET | `/bookings/:orderId/reschedule/eligibility` |
| GET | `/bookings/:orderId/reschedule/slots` |
| POST | `/bookings/:orderId/reschedule` |
| GET | `/bookings/:orderId` |
| POST | `/bookings/:orderId/abandon` |
| POST | `/bookings/:orderId/confirm-payment` |
| POST | `/bookings/:orderId/cancel-item/quote` |
| POST | `/bookings/:orderId/cancel-item` |
| POST | `/bookings/:orderId/cancel` |

### Book services assistant

[Route definitions](src/routes/bookServicesAssistant.ts)

| Method | Path |
| --- | --- |
| POST | `/book-services/assistant/conversations` |
| GET | `/book-services/assistant/conversations/:conversationId` |
| POST | `/book-services/assistant/conversations/:conversationId/messages` |
| POST | `/book-services/assistant/conversations/:conversationId/end` |

### Assignments

[Route definitions](src/routes/assignments.ts)

| Method | Path |
| --- | --- |
| GET | `/admin/assignments/pending` |
| GET | `/admin/assignments/qc-orders/:orderId` |
| POST | `/admin/assignments/assign` |
| POST | `/admin/assignments/assign-direct` |
| POST | `/admin/assignments/assign-partner-direct` |
| POST | `/admin/assignments/assign-qc-partner-direct` |
| POST | `/admin/assignments/reassign-qc-partner-direct` |
| POST | `/admin/assignments/unassign-qc-partner` |
| GET | `/admin/assignments/qc-orders/:orderId/partner-eligibility/:partnerProfileId` |
| POST | `/admin/assignments/qc-orders/:orderId/partner-eligibility` |
| POST | `/admin/assignments/unassign` |
| GET | `/admin/assignments/by-task/:taskId` |

### Partner book now

[Route definitions](src/routes/partnerBookNow.ts)

| Method | Path |
| --- | --- |
| GET | `/book-now/available-leads` |
| GET | `/book-now/available-qc-orders` |
| POST | `/book-now/qc-orders/:id/apply` |
| POST | `/book-now/qc-orders/:id/complete` |
| POST | `/book-now/tasks/:id/partner-accept` |
| GET | `/book-now/my-offers` |
| POST | `/book-now/tasks/:id/offer-response` |
| GET | `/book-now/my-leads` |
| POST | `/book-now/service-area-change-preview` |
| PATCH | `/book-now/tasks/:id/status` |
| POST | `/book-now/tasks/:id/confirm-assignment` |
| GET | `/book-now/admin/unacknowledged-leads` |
| GET | `/book-now/cancellation-pass-status` |

### Partner location

[Route definitions](src/routes/partnerLocation.ts)

| Method | Path |
| --- | --- |
| POST | `/tasks/:id/helper-location` |
| GET | `/tasks/:id/partner-location` |
