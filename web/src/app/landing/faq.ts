/**
 * The landing page's questions and answers. Plain data in its own file because three readers share it: the page
 * (landing.ts), and the build's SEO step (web/scripts/seo.mjs), which writes them as FAQPage schema and as the
 * text a crawler without JavaScript reads. Every answer must match what the product does today.
 */
export const FAQS: readonly { readonly q: string; readonly a: string }[] = [
  {
    q: 'How many messages can I send a day?',
    a: 'It depends on your number. A new number starts with a small daily limit that grows as the number becomes established, up to 1,000 a day per number. Add more numbers to send more. Your plan sets the monthly total.',
  },
  {
    q: 'Will my number get banned?',
    a: 'No tool can promise that. Wuzie lowers the risk: it caps how much a number sends a day, shows “typing…” before each message, leaves random gaps between messages and takes short breaks along the way.',
  },
  {
    q: 'Do I need the WhatsApp Business API?',
    a: 'No. Campaigns go out from the WhatsApp or WhatsApp Business number you already use, through WhatsApp Web and Wuzie Sender, our Chrome extension. There is no Meta approval to wait for.',
  },
  {
    q: 'What do I need to send a campaign?',
    a: 'A computer with Chrome, WhatsApp Web signed in with your number, and Wuzie Sender from the Chrome Web Store. Keep the WhatsApp Web tab open while a campaign sends; closing the Wuzie panel does not stop it.',
  },
  {
    q: 'Is Wuzie Sender free?',
    a: 'Adding it from the Chrome Web Store is free. It signs in with your Wuzie account, and the messages it sends count toward your plan.',
  },
  {
    q: 'Does Wuzie Sender work on my phone?',
    a: 'No. It runs in Chrome on a computer, inside WhatsApp Web. Replies still reach your phone as usual.',
  },
  {
    q: 'Can I send images, PDFs and buttons?',
    a: 'Yes. Text, images, documents and video, plus WhatsApp reply buttons, list menus and carousels your customers tap to answer.',
  },
  {
    q: 'What happens when people reply?',
    a: 'Replies come straight to your WhatsApp number, so you answer them on your phone as usual. Automatic replies to common questions are coming soon.',
  },
  {
    q: 'How do I get an account?',
    a: 'Accounts are set up for you. Choose Free Access, tell us about your business, and we create your workspace and send the sign-in details. Your plan runs until the end date set for it.',
  },
];
