/**
 * About / privacy page: explains that Spin has no accounts, uses an anonymous
 * device id, what is stored on-device and server-side, and that payments are
 * never handled by Spin.
 */
import { TopBar } from '../components/TopBar';
import { readHelpedLoads } from '../storage';

export function AboutPage() {
  const helpedLoads = readHelpedLoads();
  return (
    <div className="app-shell">
      <TopBar
        back={{ href: '/rooms', label: 'Rooms' }}
        right={
          <a className="top-link" href="/rooms">
            Home
          </a>
        }
      />
      <main className="page about-page">
        <header className="room-heading">
          <p className="eyebrow">Spin</p>
          <h1>About &amp; privacy</h1>
          <p className="lede">
            Spin helps NYU students find a free washer or dryer before hauling a basket across
            campus. It is deliberately small: no accounts, no payments, no tracking.
          </p>
        </header>

        <section className="prose-card helped-card" aria-label="Your contribution">
          <h2>Your help</h2>
          <p className="helped-count">
            You've helped {helpedLoads} load{helpedLoads === 1 ? '' : 's'}.
          </p>
          <p>
            That’s this device’s own count of reports you’ve sent. No account, no leaderboard.
          </p>
        </section>

        <section className="prose-card">
          <h2>No accounts</h2>
          <p>
            You never sign in, and Spin never asks for your name, email, phone number, or NYU
            NetID. The first time you open the app, your browser generates a random anonymous
            device ID (a UUID) and saves it in this browser’s local storage. Spin sends that ID
            in the <code>X-Device-Id</code> header so it can rate-limit reports and know which
            push subscription belongs to which watch.
          </p>
        </section>

        <section className="prose-card">
          <h2>What is stored on your device</h2>
          <ul>
            <li>The anonymous device ID used for API requests.</li>
            <li>Your last selected building and laundry room.</li>
            <li>Your remembered “notify me when done” toggle and your local helped-loads count.</li>
            <li>
              Personal “I just started this” countdown start times and the IDs of watches you
              created, so the buttons show the right state when you come back.
            </li>
          </ul>
          <p>
            You can clear all of it at any time by clearing this site’s data in your browser
            settings. That creates a new anonymous device ID the next time you open Spin.
          </p>
        </section>

        <section className="prose-card">
          <h2>What is stored on the server</h2>
          <ul>
            <li>
              <strong>Reports:</strong> the machine, the type of report (started, wrong, broken,
              fixed), the anonymous device ID, and a timestamp.
            </li>
            <li>
              <strong>Watches:</strong> the anonymous device ID, the room/machine/type you want
              to be notified about, when you created it, and when it fired.
            </li>
            <li>
              <strong>Push subscriptions:</strong> if you enable notifications, your browser’s
              push endpoint and encryption keys, linked to the anonymous device ID. These are
              only used to deliver the notifications you asked for.
            </li>
            <li>
              <strong>Machine status history:</strong> machine states and timestamps from the
              enabled status sources, kept for 7 days (this will power future busy-times
              charts). Student reports are part of this history.
            </li>
          </ul>
          <p>
            Like most web servers, the server may also keep standard request logs (including IP
            addresses) for security and debugging. Report rate limiting keeps recent report
            counts per device and IP address in memory only.
          </p>
        </section>

        <section className="prose-card">
          <h2>Payments</h2>
          <p>
            Spin never handles payments and never sees card or bank details. The “Pay in vendor
            app” button only opens the laundry vendor’s app (or your device’s app store if no
            deep link is configured). Once you leave Spin, the vendor’s own privacy policy
            applies.
          </p>
        </section>

        <section className="prose-card">
          <h2>Data we do not collect</h2>
          <p>
            No names, emails, phone numbers, payment details, contacts, location, or advertising
            identifiers. No analytics or third-party trackers are built into Spin.
          </p>
        </section>

        <div className="about-actions">
          <a className="primary-btn" href="/rooms">
            Back to rooms
          </a>
          <a className="secondary-btn" href="/admin/posters">
            Printable posters &amp; QR sheet
          </a>
        </div>
      </main>
    </div>
  );
}
