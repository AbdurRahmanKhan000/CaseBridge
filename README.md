# CaseBridge

**Report safely. Track privately. Answer on time.**

![Live](https://img.shields.io/badge/Live-arkecosystem.vercel.app-0f766e?style=flat-square)
![React](https://img.shields.io/badge/React-19-61dafb?style=flat-square&logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-3178c6?style=flat-square&logo=typescript&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-PostgreSQL-3ecf8e?style=flat-square&logo=supabase&logoColor=white)

CaseBridge is an anonymous university complaint system. A student can report a problem without creating an account or revealing their identity, receive a private tracking code, follow the case, and communicate with the committee handling it — while staff manage every case through role-based access, response deadlines and overdue alerts.

**Live project:** https://arkecosystem.vercel.app/

## Why CaseBridge?

Many students stay silent because reporting a problem usually means revealing who they are. A complaint about harassment, unfair treatment, or a broken facility can feel risky when your name is attached to it.

CaseBridge removes that barrier:

- Identity is never required to submit a report.
- The private tracking code — shown once to the reporter — is the only key needed to follow the case.
- Communication continues through the case page, so the committee can ask questions without ever learning who reported.
- Every case has a response deadline, so reports are answered on time instead of being forgotten.

## How it works

### For students

1. **Report** — describe the problem and attach evidence if needed. No account, no name, no personal details.
2. **Save your code** — after submitting, you receive a private tracking code and a QR code. Keep them safe; they are your only key to the case.
3. **Track** — enter the code or scan the QR code at any time to see the case status.
4. **Communicate** — exchange messages with the committee through the case page, still completely anonymous.

### For staff

1. **Sign in** to the staff portal with a role-based account.
2. **Review** new cases on the dashboard, with counts and charts for a quick overview.
3. **Handle** each case within its response deadline. Overdue cases raise alerts so nothing is left waiting.
4. **Reply** to the reporter through the case page — the reporter's identity is never exposed.

## Features

### Reporting and tracking

- Anonymous case submission — no account required
- Private tracking code with QR-based tracking
- Evidence attachments with each report
- Secure two-way messaging between reporter and committee
- Quick Exit option that leaves the page immediately for student safety

### Case management

- Role-based staff access: committee member, committee lead and system admin
- Dashboard with case counts, insights and charts, scoped to each staff member's role
- Response deadlines on every case
- Overdue alerts and staff email notifications
- Case status tracking from submission to resolution

### Privacy and safety

- No name, student ID or account is required to report
- The tracking code is the reporter's only credential — there is no public link to a case
- Staff see only the cases their role allows
- Email alerts carry case references and deadlines, never the reporter's messages or tracking code

## Technology stack

| Layer | Technology |
|---|---|
| Frontend | React 19, Vite, TypeScript, Tailwind CSS |
| Backend | Server-side API deployed as Vercel functions |
| Database | PostgreSQL on Supabase, shared by all users |
| Email | SMTP notifications for staff alerts |
| Testing | Vitest unit and server tests, plus browser journey checks |
| Hosting | Vercel |

Cases are stored in the shared database — never only in the reporter's browser — so a case can be tracked from any device with the private code.

## Running locally

```bash
git clone https://github.com/AbdurRahmanKhan000/CaseBridge.git
cd CaseBridge
npm install
npm run dev
```

Database and email settings must be configured through environment variables before the app can run fully. Set your own values locally and never commit secret values to the repository.

## Testing

```bash
npm test
```

The test suite covers the core reporting, tracking, messaging and staff workflows, so changes can be checked before they reach the live system.

## Project status

CaseBridge is a working, deployed system, presented at the University of Engineering and Technology Peshawar in December 2026. It was built as a Software Engineering semester project, with a full requirements set, system diagrams and a formal SRS produced alongside the working software.

---

*University of Engineering and Technology Peshawar*
