import { createFileRoute } from "@tanstack/react-router";
import { LegalPage } from "@/components/payro/LegalPage";

export const Route = createFileRoute("/terms")({ component: Terms });

function Terms() {
  return (
    <LegalPage title="Terms of use" updated="21 December 2026">
      <p>By using Payro you agree to these terms.</p>
      <h2>What Payro does</h2>
      <p>
        Payro helps you split bills and keep track of who owes what. Payro does not hold your money.
        When you pay through Payro, the payment goes from your mobile money account to the person or
        restaurant you are paying, through our payment partners.
      </p>
      <h2>Your account</h2>
      <ul>
        <li>Use your own phone number and keep your sign-in secure.</li>
        <li>Only add people who agreed to share a bill with you.</li>
        <li>Amounts you enter are your responsibility. Check a bill before you split it.</li>
      </ul>
      <h2>Payments</h2>
      <p>
        A payment counts as confirmed only when the payment partner confirms it. Payments you mark
        as paid in cash are records between you and the other person, not payments made through
        Payro. Refunds for restaurant bills are handled by the restaurant.
      </p>
      <h2>Restaurants</h2>
      <p>
        Restaurants on Payro are responsible for their bills, prices and taxes, and for the Till or
        Paybill that receives payments.
      </p>
      <h2>Ending your account</h2>
      <p>
        You can delete your account at any time once your open bills are settled. We may suspend
        accounts used for fraud or abuse.
      </p>
      <h2>Changes</h2>
      <p>We will tell you in the app before these terms change in a way that affects you.</p>
    </LegalPage>
  );
}
