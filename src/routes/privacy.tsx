import { createFileRoute } from "@tanstack/react-router";
import { LegalPage } from "@/components/payro/LegalPage";

export const Route = createFileRoute("/privacy")({ component: Privacy });

function Privacy() {
  return (
    <LegalPage title="Privacy policy" updated="21 December 2026">
      <p>
        This explains what Payro collects, why, and the choices you have. It applies to the Payro
        app and the Payro restaurant portal in Kenya and Uganda.
      </p>
      <h2>What we collect</h2>
      <ul>
        <li>Your name, phone number, and email if you sign in with Google.</li>
        <li>Bills you add or join: amounts, items, receipts you scan, and who owes what.</li>
        <li>Payments recorded in Payro, including mobile money references.</li>
        <li>Friends and groups you add, and reminders you send or receive.</li>
      </ul>
      <h2>Why we use it</h2>
      <ul>
        <li>To split bills and show balances to the people on each bill.</li>
        <li>To send payment prompts and confirmations through payment partners.</li>
        <li>To send reminders and notifications you or your friends ask for.</li>
        <li>To keep accounts secure and meet legal and tax obligations.</li>
      </ul>
      <h2>Who sees it</h2>
      <p>
        People on a bill or in a group see your name and what you owe or paid there. Restaurants see
        the guests in their own sessions. Receipt images are read by an AI service to list the
        items. Mobile money payments go through our payment partners. We don't sell your data.
      </p>
      <h2>How long we keep it</h2>
      <p>
        We keep your data while your account is open. Payment records may be kept longer where the
        law requires it.
      </p>
      <h2>Your rights</h2>
      <p>
        Under Kenya's Data Protection Act 2019 and Uganda's Data Protection and Privacy Act 2019,
        you can ask to see, correct or delete your data. You can delete your account in Profile →
        Delete account. Bills other people rely on keep an entry named "Deleted user".
      </p>
    </LegalPage>
  );
}
