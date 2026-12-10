// Raw Talent Sales Academy content, v1 (Joy, 10 Dec 2026).
// Built from the RT knowledge sources (Welcome booklet, onboarding SOPs, FAQ guides,
// booking SOPs, employment agreement, Sales Playbook session 1 Dec, Lead Wash code,
// Journeys mapping). Anything marked "TO CONFIRM" is a known open question.
window.ACADEMY_CONTENT = {
  title: 'Welcome to the Raw Talent Sales Academy',
  intro: 'Everything you need before your first call: who we are, how bookings and onboarding work, and exactly what the Sales Team does every day. Work through the four batches in order.',
  batches: [
    // ════════════════════════════ BATCH 1 ════════════════════════════
    {
      title: 'Raw Talent Fundamentals', icon: '🏢',
      blurb: 'Who we are, what we sell, the sector we work in, and the team you are joining.',
      lessons: [
        {
          id: 'f1-who-we-are', title: 'Who we are and what we sell',
          goal: 'Understand our business in one minute, the way you will explain it on the phone.',
          slides: [
            { title: 'Raw Talent in one sentence', blocks: [
              { t: 'text', html: '<p><b>Raw Talent is an Australian staffing agency that places qualified educators in early childhood and school-age care services.</b> Centres book educators through our app and portal, and our educators accept shifts near home.</p>' },
              { t: 'stats', items: [['8+ years', 'operating in the early childhood sector'], ['2 sectors', 'Early childhood (ECEC) and Outside School Hours Care (OSHC)'], ['App-first', 'centres book and educators accept shifts in the Raw Talent app and portal']] },
              { t: 'callout', kind: 'tip', html: 'Our number one goal, in Liam\'s words: <b>to be the best agency in the country</b>. Not the biggest. Success is measured by how innovative we are, how amazing our customer service is, and how much we invest in our educators.' }
            ]},
            { title: 'What we sell', blocks: [
              { t: 'cols', cols: [
                { title: '⏱️ Casual (temp) educators', text: 'Our core business and most of our income.', points: ['Centres book an educator for a shift', 'Educators and cooks accept shifts in the app', 'We earn the margin between what the centre pays and what the educator is paid'] },
                { title: '🤝 Permanent placements', text: 'When a centre wants to hire someone permanently.', points: ['Full time, or to cover a period of leave', 'The centre pays a release fee', 'Casual-to-permanent conversions also attract a fee'] },
                { title: '🎁 First Booking Free', text: 'Our main offer to new and dormant centres.', points: ['A centre tries us with no cost on their first booking', 'Ideally with an educator they already know', 'You will learn the full flow in Batch 4'] }
              ]},
              { t: 'quiz', q: 'Where does most of Raw Talent\'s income come from?', options: [['Permanent placement release fees', 'Perm is a service we offer, but casual is the core.'], ['The margin on casual (temp) shifts', 'Correct: the difference between the centre\'s charge rate and the educator\'s pay rate.'], ['App subscriptions paid by centres', 'Centres don\'t pay a subscription.']], answer: 1 }
            ]},
            { title: 'What clients tell us they value', blocks: [
              { t: 'text', html: '<p>When directors were asked why they stay with Raw Talent, they said:</p>' },
              { t: 'flips', title: 'Tap each card', items: [['Peace of mind', 'They trust the educator we send will turn up and do a great job.'], ['Speed', 'Bookings fill fast. One director loves booking on the app at 5:45am when sick calls come in.'], ['Proactive communication', 'Our morning team calls to confirm their hand-picked educators are locked in.'], ['Educator quality', 'The number one reason directors stay.']] },
              { t: 'callout', kind: 'tip', html: 'Use these exact words on your calls. "Peace of mind, speed, and a team that calls you before you have to call us" is what our happiest centres say.' }
            ]}
          ]
        },
        {
          id: 'f2-sector', title: 'The childcare sector in Australia',
          goal: 'Know the services, roles and qualifications so you sound like you belong in the industry.',
          slides: [
            { title: 'ECEC vs OSHC', blocks: [
              { t: 'cols', cols: [
                { title: '👶 ECEC: Early Childhood Education and Care', points: ['Long Day Care (also called Early Learning Centres)', 'Children aged 0 to 6', 'Open at least 12 hours a day, 48 weeks a year', 'Our main market'] },
                { title: '🎒 OSHC: Outside School Hours Care', points: ['Before-school, after-school and vacation care', 'School-aged children', 'Short shifts, usually 2 to 3 hours', 'Educators need OSHC experience and DoFoodSafely'] }
              ]},
              { t: 'table', head: ['Service type', 'Do we work with it?'], rows: [['Long Day Care', '✅ Yes, our biggest market'], ['OSHC', '✅ Yes, a growing focus'], ['Sessional Kindergarten (9am to 3pm)', '⚪ Rarely need agency staff'], ['Family Day Care', '❌ Not part of our business']] }
            ]},
            { title: 'Who is who in a centre', blocks: [
              { t: 'flow', title: 'Centre hierarchy (top to bottom)', steps: [['Centre Director', 'Usually our decision maker'], ['Assistant Director / 2IC', 'Second in charge'], ['Educational Leader', 'Leads the program'], ['ECT', 'Early Childhood Teacher (degree)'], ['Room Leader', 'Usually Diploma'], ['Assistant Educator', 'Usually Cert III']] },
              { t: 'callout', kind: 'tip', html: 'The <b>Centre Director</b> (or the 2IC) almost always decides on agencies. When you call, ask for them by name.' }
            ]},
            { title: 'Qualifications decide which shifts an educator can take', blocks: [
              { t: 'table', head: ['Code', 'Qualification', 'Can work'], rows: [['ECT', 'Early Childhood Teacher (degree)', 'ECT and Diploma shifts'], ['DE', 'Diploma', 'Diploma / Qualified Educator shifts'], ['Cert III', 'Certificate III', 'Assistant Educator shifts only'], ['TE', 'Studying towards Cert III or Diploma', 'Depends on state and progress'], ['CC / KH', 'Childcare Cook / Kitchen Hand', 'Cook and kitchen shifts']] },
              { t: 'callout', kind: 'rule', html: 'Rule to remember: an educator with a completed Cert III who is enrolled in and actively studying a Diploma counts as <b>Diploma level</b>.' },
              { t: 'callout', kind: 'tip', html: 'Why it matters: <b>ratio</b> is the number of educators per child, and centres must meet it every hour they are open. Separately, at least 50% of educators counted in ratio must hold, or be actively working towards, a Diploma or higher. When a centre is short on either, they need us today.' },
              { t: 'sort', q: 'Which shift can each educator take?', buckets: ['Assistant Educator only', 'Diploma shifts', 'ECT shifts'], items: [['Maria: Cert III, not studying', 0], ['Jon: Diploma', 1], ['Ana: Bachelor of Early Childhood Teaching', 2], ['Lee: Cert III, enrolled in a Diploma', 1]] }
            ]}
          ]
        },
        {
          id: 'f3-team-tools', title: 'Our team and our tools',
          goal: 'Know who does what, and the systems you will use every day.',
          slides: [
            { title: 'How the team fits together', blocks: [
              { t: 'cols', cols: [
                { title: '🧭 Leadership and field sales', points: ['<b>Liam</b>: founder and director, leads strategy and big accounts', '<b>Workforce Partners (WFPs)</b>: visit centres in person and own the centre relationship (e.g. <b>Gwen</b> in SA)', 'WFPs visit centres between 10:30am and 2:30pm only, never at drop-off or pick-up'] },
                { title: '⚙️ Operations (mostly Philippines)', points: ['<b>Sophia</b>: Operations Manager (AM)', '<b>Joy</b>: Operations Manager (PM), also builds HeartBeat and our email journeys', 'Morning and afternoon consultants fill bookings and onboard educators'] },
                { title: '📞 Sales Team (you)', points: ['A dedicated phone sales team in Manila, separate from the ops consultants', 'You support the WFPs by phone', 'You own the smaller centres (Tiers D and E) and help every tier stay consistent'] }
              ]},
              { t: 'callout', kind: 'rule', html: 'Relationships belong to <b>people, not states</b>: whoever sets up or meets a centre owns it, and their name appears on that centre\'s emails.' }
            ]},
            { title: 'The tools you will use', blocks: [
              { t: 'flips', items: [['RT Portal / RT app', 'Raw Talent\'s own system. Centres create bookings, educators accept shifts, onboarding and documents live here. It is the source of truth.'], ['HeartBeat', 'Our internal CRM: leads, Lead Wash, centres, call lists, voice notes. It reads from RT but never changes RT data.'], ['Customer.io', 'Sends our automated email journeys to centres and educators.'], ['JobAdder', 'Our applicant database (around 20,000 past applicants).'], ['Webex', 'Your softphone for calls.'], ['ClickUp and Slack', 'Handover notes, SOPs and team chat.']] },
              { t: 'callout', kind: 'stop', html: '<b>"If it\'s not in HeartBeat, it didn\'t happen."</b> Every call, outcome and next step gets logged straight away.' },
              { t: 'quiz', q: 'A centre changed its phone number on your call. Where do you record it?', options: [['In HeartBeat, on the lead or centre, straight away', 'Yes. HeartBeat is where sales notes live.'], ['In a notebook, and update it at the end of the week', 'Notes that aren\'t logged straight away get lost.'], ['You change it directly in the RT Portal yourself', 'Sales logs in HeartBeat. RT data is updated by the right RT team.']], answer: 0 }
            ]},
            { title: 'Words you will hear every day', blocks: [
              { t: 'flips', items: [['WFP', 'Workforce Partner: the field rep who owns a centre relationship.'], ['FBF', 'First Booking Free.'], ['Lead', 'A centre we don\'t work with yet, saved in HeartBeat.'], ['Lead Wash', 'Re-calling existing leads to check they are real and worth pursuing.'], ['Dormant', 'A centre that has stopped booking for much longer than usual.'], ['Fill rate', 'Filled bookings ÷ (filled + unfilled).'], ['Plan B', 'Being a centre\'s back-up agency when they already have a main one.'], ['Favourite', 'An educator a centre has marked as one of their preferred people.']] }
            ]}
          ]
        }
      ]
    },
    // ════════════════════════════ BATCH 2 ════════════════════════════
    {
      title: 'Booking Basics', icon: '📅',
      blurb: 'How a booking is created, filled and cancelled, and what that means for centres.',
      lessons: [
        {
          id: 'b1-life-of-booking', title: 'The life of a booking',
          goal: 'Follow a booking from the centre\'s request to a completed shift.',
          slides: [
            { title: 'From request to shift', blocks: [
              { t: 'flow', steps: [['Centre creates a booking', 'In the app or web portal (about 80% use the portal)'], ['Released to educators', 'Everyone within about 25 to 30 km gets a notification'], ['Educator accepts', 'It moves to their "My Bookings"'], ['Centre is notified', '"Your booking is live", then "Booking filled" emails'], ['Shift completed', 'Educator confirms times; paid weekly']] },
              { t: 'callout', kind: 'tip', html: 'A centre can also <b>request a named educator</b> (often a favourite). If that educator doesn\'t accept, the booking opens up to everyone else.' },
              { t: 'order', q: 'Put the booking in order', items: ['Centre creates the booking', 'Nearby educators get a notification', 'An educator accepts the shift', 'The centre gets the "Booking filled" email', 'The shift is completed'] }
            ]},
            { title: 'Booking statuses', blocks: [
              { t: 'table', head: ['Status', 'Meaning', 'Counts as'], rows: [['Created', 'Booking posted, nobody yet', '<span class="pill" style="background:#fef3c7;color:#b45309">Open</span>'], ['Requested', 'Sent to a named educator first', '<span class="pill" style="background:#fef3c7;color:#b45309">Open</span>'], ['Assigned / Accepted', 'An educator has it', '<span class="pill" style="background:#dcfce7;color:#15803d">Filled</span>'], ['Completed', 'Shift done', '<span class="pill" style="background:#dcfce7;color:#15803d">Filled</span>'], ['Cancelled', 'Cancelled by centre, educator or because we couldn\'t fill it', '<span class="pill" style="background:#fee2e2;color:#b91c1c">Cancelled</span>']] },
              { t: 'stats', items: [['≈ 95–96%', 'our recent fill rate'], ['Fill rate =', 'filled ÷ (filled + unfilled)']] },
              { t: 'quiz', q: 'A booking was cancelled with the reason "Unfilled". What does that mean?', options: [['The centre changed its mind', 'That would be a centre reason, like "no longer required".'], ['We couldn\'t find an educator, and it counts against our fill rate', 'Correct. This is the one we never want.'], ['The educator was sick', 'That is an educator reason.']], answer: 1 }
            ]},
            { title: 'Why bookings get cancelled (and what it tells you)', blocks: [
              { t: 'cols', cols: [
                { title: '🏫 Centre cancelled', points: ['Booking error (duplicate, wrong date)', 'No longer needed (fewer children, staff returned)', '<b>Alternative coverage found</b>: own staff, or <b>another agency</b>', 'Room or centre closure'] },
                { title: '👩‍🏫 Educator cancelled', points: ['Sick, medical or injury', 'Family emergency', 'Car, transport or weather', 'Accepted by accident or double booked', 'Didn\'t want the shift'] },
                { title: '❗ Unfilled', points: ['We couldn\'t fill it', 'Hurts trust and fill rate', 'The fix is more great educators near that centre'] }
              ]},
              { t: 'callout', kind: 'tip', html: 'Sales signal: a cancellation reason of <b>"Another agency sourced"</b> tells you a competitor is working at that centre. That is worth a conversation.' }
            ]}
          ]
        },
        {
          id: 'b2-rules', title: 'Minimums, cancellations and favourites',
          goal: 'Answer the rule questions centres ask on calls, correctly.',
          slides: [
            { title: 'Minimum engagement', blocks: [
              { t: 'stats', items: [['2 hours', 'minimum for an OSHC shift'], ['3 hours', 'minimum for an early childhood shift']] },
              { t: 'text', html: '<p>If a centre no longer needs the educator for the minimum time, the educator is still ordinarily paid at least the minimum.</p>' },
              { t: 'callout', kind: 'rule', html: '<b>Late cancellations:</b> under our current employment agreement and client terms, a shift cancelled less than <b>1 hour</b> before start is ordinarily paid at the minimum. Older SOPs mention a 2-hour window. <b>TO CONFIRM with Sophia</b> before quoting a window to a centre, and never promise a fee waiver yourself.' },
              { t: 'quiz', q: 'An OSHC centre asks: "What\'s the shortest shift we can book?"', options: [['1 hour', 'Too short.'], ['2 hours', 'Correct for OSHC.'], ['3 hours', 'That is the early childhood minimum.']], answer: 1 }
            ]},
            { title: 'Favourites and requests', blocks: [
              { t: 'text', html: '<p>Centres can mark educators as <b>favourites</b> and <b>request</b> them by name. This is one of the most powerful tools we have: centres that use favourites book more and stay longer.</p>' },
              { t: 'mock', title: 'Centre view (example)', badge: ['Favourite ⭐', '#E0F7FC', '#005CAB'], rows: [['Educator', 'Priya S. (Diploma)'], ['Shifts at this centre', '14 in the last 6 weeks'], ['Favourited?', 'Not yet'], ['Opportunity', '"Priya has been with you 14 times. Would you like me to add her as a favourite so she sees your bookings first?"']] },
              { t: 'callout', kind: 'tip', html: 'Look for educators who have worked at a centre a lot in the last 4 to 6 weeks but aren\'t favourited yet. Suggesting it is an easy, helpful reason to call.' }
            ]},
            { title: 'Common booking questions', blocks: [
              { t: 'scenario', who: 'Centre director', setup: '"I requested Priya for tomorrow but she hasn\'t accepted. Is your app broken?"', options: [['"Sorry, our app has been glitchy lately."', 'Never blame the system without checking first.'], ['"Let me check the request now. If Priya can\'t take it, it opens to other great educators nearby, and I can suggest who."', 'Investigate, reassure and offer a solution.'], ['"You\'ll need to call our booking team."', 'Don\'t pass the problem on. Help, then hand over properly if needed.']], answer: 1 },
              { t: 'callout', kind: 'tip', html: 'Golden rules from our ops team: listen before solving, never blame the educator, never blame the system without investigating, and end every call positively.' }
            ]}
          ]
        }
      ]
    },
    // ════════════════════════════ BATCH 3 ════════════════════════════
    {
      title: 'Onboarding Basics', icon: '🧾',
      blurb: 'How an applicant becomes an active educator, and the checks that keep children safe.',
      lessons: [
        {
          id: 'o1-journey', title: 'From applicant to active educator',
          goal: 'Know the onboarding steps and statuses so you can guide educators and spot leads.',
          slides: [
            { title: 'The onboarding journey', blocks: [
              { t: 'flow', steps: [['Download the app', 'Choose "Looking for Work"'], ['Profile and qualification', 'Personal details, photo, qualification'], ['Vetting call', 'A short call to check fit and experience'], ['Documents', 'WWCC, first aid, ID, right to work, references'], ['Contract, bank and super', 'Signs the employment agreement'], ['Active', 'Can accept shifts']] },
              { t: 'callout', kind: 'tip', html: 'The new app splits this into <b>Phase 1</b> (photo, qualification, last two workplaces, then book a vetting call) and <b>Phase 2</b> (document upload). The Sales Team will run many of the Phase 1 vetting calls.' }
            ]},
            { title: 'Educator statuses in RT', blocks: [
              { t: 'table', head: ['Status', 'What it means for you'], rows: [['Vetting Call', 'Needs their vetting call'], ['In Progress', 'Onboarding started, documents still missing'], ['Pending Reference', 'Waiting on a reference'], ['Awaiting Activation', 'Submitted, waiting for final approval'], ['Active', 'Can work. "Ready to roster" when fully compliant'], ['Not Interested', 'Has opted out'], ['Do Not Use', 'Permanently restricted. Never place.']] },
              { t: 'sort', q: 'Can this educator be sent on a shift today?', buckets: ['Yes', 'No'], items: [['Active, all documents in date', 0], ['Awaiting Activation', 1], ['In Progress, WWCC missing', 1], ['Do Not Use', 1]] }
            ]}
          ]
        },
        {
          id: 'o2-compliance', title: 'Compliance and child safety',
          goal: 'Understand the documents we require and why they are never negotiable.',
          slides: [
            { title: 'Documents every educator needs', blocks: [
              { t: 'flips', items: [['Working with Children Check', 'VIC and SA: WWCC (employee). ACT: WWVP. QLD: BlueCard. Volunteer checks are not accepted.'], ['Approved qualification', 'Checked against the ACECQA approved list. OSHC has its own list.'], ['First Aid and CPR', 'HLTAID012 (first aid in an education and care setting). RT currently also accepts HLTAID011. First aid is valid 3 years; whether CPR needs a 12-month refresh is TO CONFIRM with Sophia.'], ['Child Safety Training', 'Required by Raw Talent for every educator, in every state (free online course).'], ['Right to work and ID', 'Passport or citizenship; visas checked on VEVO.'], ['References', 'Two childcare references with a work or centre email.'], ['VIC extras (Raw Talent requirements)', 'National Police Check and Protecting Children (Mandatory Reporting).'], ['OSHC extras', 'OSHC qualification, OSHC experience, DoFoodSafely certificate.']] },
              { t: 'callout', kind: 'stop', html: '<b>Never send, promise or "pencil in" an educator who isn\'t fully compliant.</b> Not for a favourite client, not "just this once", not even if the renewal is "definitely coming". Child safety comes first, always.' }
            ]},
            { title: 'Check yourself', blocks: [
              { t: 'scenario', who: 'Centre director', setup: '"Can you send Jess tomorrow? I know her WWCC expired last week but she says the new one is coming any day."', options: [['"Sure, I\'ll make an exception since you know her."', 'Never. This is a legal and child safety breach.'], ['"I can\'t send anyone without a current check, but let me find you another great educator for tomorrow, and I\'ll let you know the moment Jess is cleared."', 'Clear no, calm explanation, and a solution.'], ['"I\'ll check with my manager and maybe."', 'There is no maybe here. The answer is no.']], answer: 1 },
              { t: 'quiz', q: 'An educator in Queensland uploads a volunteer BlueCard. Is that OK?', options: [['Yes, any BlueCard works', 'Volunteer cards are not accepted for paid work.'], ['No, they need a paid (P) or exemption (E) BlueCard', 'Correct.']], answer: 1 }
            ]}
          ]
        },
        {
          id: 'o3-vetting', title: 'The gold-standard vetting call',
          goal: 'Run a 5-minute vetting call that qualifies the educator and uncovers leads.',
          slides: [
            { title: 'The five parts', blocks: [
              { t: 'flow', steps: [['Warm opening', 'Friendly, use their name, explain the call'], ['Experience and rapport', 'Where have they worked? What do they love?'], ['Qualification check', 'Confirm their qualification and level'], ['Workforce discovery', 'Which agencies, which centres, favourites, other agency educators'], ['Next steps', 'Explain onboarding and what happens next']] },
              { t: 'callout', kind: 'tip', html: 'Agency experience is a <b>positive</b>. Educators who already work for an agency know the job, and it can mean stronger pay with us. It also tells us which centres use agencies, and <b>those centres are our leads</b>.' }
            ]},
            { title: 'Listen to an example', blocks: [
              { t: 'script', lines: [['You', 'Hi Sarah, it\'s Ana from Raw Talent, thanks for registering! Have you got five minutes for a quick welcome chat?'], ['Sarah', 'Yeah, sure.'], ['You', 'Lovely. Tell me a bit about where you\'ve been working lately.'], ['Sarah', 'I\'m doing casual shifts through another agency, mostly at two centres in Richmond.'], ['You', 'That\'s great experience. Which centres are they, and roughly how often are you there?'], ['Sarah', 'Little Oaks three days a week, and Sunflower sometimes.'], ['You', 'Do they use a few agency educators, or mostly you?'], ['Sarah', 'Little Oaks has agency people every day.']] },
              { t: 'quiz', q: 'What is the most valuable thing Ana learned for the Sales Team?', options: [['Sarah lives in Richmond', 'Useful, but not the main win.'], ['Little Oaks uses agency educators every day, and Sarah works there 3 days a week', 'Yes. A centre that uses agency daily, with an educator they already like. That is a perfect First Booking Free lead.'], ['Sarah is friendly', 'Nice, but not a lead.']], answer: 1 }
            ]}
          ]
        }
      ]
    },
    // ════════════════════════════ BATCH 4 ════════════════════════════
    {
      title: 'Sales Training: Your Role', icon: '🚀',
      blurb: 'Your call types, Lead Wash, First Booking Free, the client matrix and handling objections.',
      lessons: [
        {
          id: 's1-role', title: 'Your role on the Sales Team',
          goal: 'Know exactly what you are responsible for, and what success looks like.',
          slides: [
            { title: 'How the sales model works', blocks: [
              { t: 'flow', steps: [['WFP visits the centre', 'Liam, Gwen or the Melbourne WFP meets them in person'], ['Centre set up', 'As a lead, or a centre in RT'], ['Emails start', 'Journey 1 with First Booking Free'], ['You call', 'Follow-up calls that complement the emails'], ['First booking', 'WFP steps back in; Journey 2 starts']] },
              { t: 'stats', items: [['~250 → 1,000', 'bookings a week: our growth goal by Dec 2027'], ['~80%', 'of bookings come from smaller (Tier D/E) centres'], ['Tiers D & E', 'are owned by the Sales Team']] }
            ]},
            { title: 'Your five call types', blocks: [
              { t: 'flips', items: [['1. Pre-first-booking centres', '"Don\'t forget your first booking is free. I can hand-pick an educator you\'ll love." Goal: their first booking.'], ['2. Existing centres', '"Some of your favourite educators are available next week. Any days you\'d like covered?"'], ['3. Educator re-engagement', 'Win educators back, and collect market intelligence: which agency, pay rate, which centres, why they left.'], ['4. Vetting calls', 'Qualify new applicants after Phase 1 and uncover the centres they work at.'], ['5. Reference calls', 'A 3 to 5 minute reference with a centre manager that uses agency staff. Often turns into a lead or a visit.']] },
              { t: 'callout', kind: 'tip', html: '<b>A call with no booking can still be a great call.</b> If an educator says "I\'ll never work for you again" but tells you which agency they use, what they are paid and which centres they work at, that is a successful call. Log everything.' },
              { t: 'sort', q: 'Which call type is this?', buckets: ['Pre-first-booking', 'Existing centre', 'Re-engagement', 'Reference'], items: [['Calling an educator who stopped working with us 4 months ago', 2], ['Calling a centre that signed up but never booked', 0], ['Calling a centre manager to confirm an applicant\'s work history', 3], ['Calling a regular centre to say their favourites are free next week', 1]] }
            ]}
          ]
        },
        {
          id: 's2-lead-wash', title: 'Lead washing, step by step',
          goal: 'Turn a big, messy lead list into a smaller list of real opportunities.',
          slides: [
            { title: 'What is a Lead Wash?', blocks: [
              { t: 'text', html: '<p>Most of our leads come from educators telling us where they work. Over time that list gets messy: wrong numbers, closed centres, duplicates, centres that never use agencies. <b>A Lead Wash means re-calling every existing lead as if it were brand new</b>, so a big unreliable list becomes a smaller solid one.</p>' },
              { t: 'stats', items: [['500 → 280', 'Liam\'s example: fewer leads, but every one is real'], ['600+', 'raw leads in HeartBeat from educator calls'], ['Archived, never deleted', 'Not viable leads keep their reason']] }
            ]},
            { title: 'The pipeline', blocks: [
              { t: 'flow', steps: [['New', 'Not washed yet'], ['Educator confirmed', 'The referring educator confirms they worked there'], ['Reference / centre called', 'You speak to the centre'], ['Visit booked', 'A WFP visit is booked'], ['Solid ✅ / Not viable', 'Kept, or archived with a reason']] },
              { t: 'order', q: 'Put the Lead Wash steps in order', items: ['Re-call the educator who gave us the lead', 'Confirm they worked there, how recently and how often', 'Call the centre and find the decision maker', 'Ask whether they use agency staff', 'Choose a verdict: Solid or Not viable', 'Book a WFP visit for Solid leads'] }
            ]},
            { title: 'Step 1: educator first', blocks: [
              { t: 'text', html: '<p>Never trust old lead data. Call the educator who suggested the centre and fill in the <b>educator check</b> in HeartBeat:</p>' },
              { t: 'mock', title: 'HeartBeat · Lead Wash · Educator check', badge: ['Educator confirmed', '#fef3c7', '#b45309'], rows: [['Worked here?', 'Yes'], ['Last shift', 'Last week'], ['How often', 'Consistently'], ['Which agency', 'Another agency (name it)'], ['Other agency educators there?', 'Yes, most days'], ['Favourite at this centre?', 'Yes'], ['Manager\'s name', 'Michelle (Director)'], ['Notes', 'Short of Diploma staff on Mondays']] },
              { t: 'callout', kind: 'tip', html: 'If the educator names <b>more centres</b>, use "Add Centre" to create new leads linked to them. If they say they never worked there, the lead is archived.' }
            ]},
            { title: 'Step 2: the centre call and verdict', blocks: [
              { t: 'mock', title: 'HeartBeat · Wash record', rows: [['Reached?', 'Yes / No answer / Wrong number'], ['Uses agency?', 'Yes / No / Not in 18+ months'], ['Decision maker', 'Name, role, direct phone, email'], ['Knows our educator?', 'Yes / No / Favourite'], ['Service type and group', 'ECEC or OSHC; big group, small, independent, council...'], ['Verdict', '<b>SOLID (keep)</b> or <b>NOT VIABLE</b> + reason']] },
              { t: 'callout', kind: 'rule', html: 'Always replace a 1300 number with the <b>direct number</b> you got on the call, and add the decision maker\'s email. Journey 1 emails go to that email.' },
              { t: 'sort', q: 'Solid or not viable?', buckets: ['SOLID', 'NOT VIABLE'], items: [['Director says they use agency staff most weeks', 0], ['The centre closed in August', 1], ['Same centre is already a lead under another name', 1], ['They haven\'t used any agency in 2 years and won\'t', 1], ['They use agency sometimes and know our educator Sarah', 0]] },
              { t: 'quiz', q: 'Not viable reasons in HeartBeat are:', options: ['No agency use, closed, duplicate, wrong details, not interested', 'Too small, too far, bad vibes', 'Any reason, typed freely'], answer: 0, why: 'Pick the exact reason so the team can report on it. Not viable leads are archived, never deleted.' }
            ]}
          ]
        },
        {
          id: 's3-fbf', title: 'First Booking Free and the email journeys',
          goal: 'Know how your calls fit with the emails, and why the first booking matters so much.',
          slides: [
            { title: 'How a new centre is nurtured', blocks: [
              { t: 'flow', steps: [['WFP logs the visit', 'Chooses First Booking Free: yes or no'], ['Journey 1 emails', 'Every 3 days: welcome, how we choose educators, meet an educator, what centres say...'], ['Your calls', '"Don\'t forget, your first booking is free"'], ['First booking!', 'Journey 1 stops, Journey 2 starts'], ['Morning-after call', 'How did it go? Show them favourites']] },
              { t: 'callout', kind: 'tip', html: 'Liam: <b>"Between this email and this email, it\'s the most pivotal part of the entire relationship."</b> The first booking and the call after it decide whether a centre stays.' }
            ]},
            { title: 'The best First Booking Free offer', blocks: [
              { t: 'text', html: '<p>The strongest offer is a free first booking <b>with an educator the centre already knows and likes</b>, often someone who has worked there through another agency. It removes all the risk.</p>' },
              { t: 'script', lines: [['You', 'Hi Michelle, it\'s Ana from Raw Talent. Gwen popped in a few weeks ago. I\'m just calling because your first booking with us is free.'], ['Michelle', 'Oh right, we\'re okay at the moment.'], ['You', 'Totally understand. Sarah, who\'s been with you through another agency on Mondays, is now with us too. If a Monday ever gets tight, I can book her in for you and it won\'t cost a dollar. Is there a day next week that\'s looking busy?']] },
              { t: 'callout', kind: 'rule', html: 'TO CONFIRM with Liam: exact First Booking Free limits (hours, roles, once per centre or per group). Until then, don\'t promise more than "your first booking is free".' }
            ]},
            { title: 'Check yourself', blocks: [
              { t: 'quiz', q: 'A centre just made its first booking. What happens next?', options: [['Nothing until they book again', 'The morning after the first booking is the most important call.'], ['Journey 2 starts, and the owner calls the morning after to ask how it went and show them how to favourite the educator', 'Correct.'], ['We immediately send an invoice reminder', 'The first booking was free.']], answer: 1 }
            ]}
          ]
        },
        {
          id: 's4-matrix', title: 'The client matrix: who to call first',
          goal: 'Use the A–E × 1–5 matrix to prioritise your day.',
          slides: [
            { title: 'Size × engagement', blocks: [
              { t: 'table', head: ['Size', 'Bookings a week', 'Owner'], rows: [['A', '100+', 'Liam / WFP'], ['B', '50–99', 'WFP'], ['C', '25–49', 'WFP'], ['D', '10–24', '<b>Sales Team</b>'], ['E', 'under 10', '<b>Sales Team</b>']] },
              { t: 'table', head: ['Engagement', 'Meaning'], rows: [['1 Platinum', 'Exclusive and regular'], ['2 Gold', 'Shared with another agency, regular'], ['3 Silver', 'Ad hoc'], ['4 Bronze', 'Dormant'], ['5 Green', 'Priority target, not yet converted']] },
              { t: 'callout', kind: 'tip', html: 'Your job is to move centres <b>left</b> (5 → 1, more engaged) and <b>up</b> (E → D, more bookings).' }
            ]},
            { title: 'Plays for D and E centres', blocks: [
              { t: 'cols', cols: [
                { title: 'Proactive availability', points: ['Call when their favourites are free next week'] },
                { title: 'Regular check-ins', points: ['A friendly call every two weeks'] },
                { title: 'App adoption', points: ['Help them book in the app themselves'] },
                { title: 'Win-back', points: ['Dormant centres get First Booking Free'] }
              ]},
              { t: 'sort', q: 'Which tier is it?', buckets: ['D', 'E', 'WFP tier (A–C)'], items: [['15 bookings a week', 0], ['3 bookings a week', 1], ['60 bookings a week', 2]] }
            ]}
          ]
        },
        {
          id: 's5-objections', title: 'Objections and great call habits',
          goal: 'Stay calm, curious and helpful when centres push back.',
          slides: [
            { title: 'The objection formula', blocks: [
              { t: 'flow', steps: [['Acknowledge', '"That makes sense."'], ['Ask', 'Find the real reason behind it'], ['Offer', 'A low-risk next step (Plan B, First Booking Free)'], ['Agree a next step', 'A day, a time, a call back']] },
              { t: 'callout', kind: 'stop', html: 'Never: argue, bad-mouth another agency, promise a discount (discounts need Liam\'s approval), or lie about where you are calling from.' }
            ]},
            { title: 'Practise', blocks: [
              { t: 'scenario', who: 'Director', setup: '"We\'re happy with our current agency."', options: [['"Our educators are much better than theirs."', 'Never bad-mouth a competitor.'], ['"That\'s great to hear. Lots of our centres keep their main agency and use us as a Plan B for the days they can\'t fill. Would it help to try us once, free, with an educator you already know?"', 'Acknowledge, Plan B, low-risk offer.'], ['"Okay, sorry to bother you."', 'Give up too early and you lose the lead.']], answer: 1 },
              { t: 'scenario', who: 'Director', setup: '"Your rates are higher than the other agency."', options: [['"I can give you $5 off an hour right now."', 'You can\'t authorise discounts. Discounts of $5/hr or more need Liam\'s approval.'], ['"Thanks for telling me. Apart from price, what matters most when you book? I\'d love to show you what you\'d get, and your first booking is free so you can compare."', 'Curious, value-focused and honest.'], ['"That\'s not true."', 'Arguing never wins.']], answer: 1 },
              { t: 'scenario', who: 'Director', setup: '"You\'re calling from overseas, aren\'t you?"', options: [['"No, I\'m in Melbourne."', 'Never lie.'], ['"I am. I\'m part of Raw Talent\'s team supporting centres across Australia, and I work closely with Gwen and Liam here. How has your week been with staffing?"', 'Honest, confident, and back to them.']], answer: 1 }
            ]},
            { title: 'Habits of a great Raw Talent salesperson', blocks: [
              { t: 'flips', items: [['Log every call', '"If it\'s not in HeartBeat, it didn\'t happen."'], ['Listen more than you talk', 'Ask open questions and let silence work.'], ['Respect their time', 'Directors are busy. Get to the point warmly.'], ['Be Australian-friendly', 'Plain, relaxed, honest. No hype, no pressure.'], ['Follow through', 'If you say you\'ll call at 3pm, call at 3pm.'], ['Take feedback well', 'Coaching is how you get great fast.']] },
              { t: 'quiz', q: 'You finish a call where the director wasn\'t interested but told you they use another agency every Monday. What do you do?', options: [['Nothing, they said no', 'That information is valuable.'], ['Log it in HeartBeat: agency used, Monday pattern, director\'s name, and a follow-up date', 'Exactly. That is market intelligence and a future opportunity.'], ['Tell a teammate and move on', 'If it\'s not in HeartBeat, it didn\'t happen.']], answer: 1 }
            ]}
          ]
        }
      ]
    }
  ]
};
