/**
 * Everyday words that developers use to name test cases. A case name is shown only if every word in it is listed here
 * (see case-names.ts), so a word that is missing hides a name and a word that is wrong can show a private one.
 *
 * Leave out words that are also first names, common surnames or the names of well-known companies: mark, will, bill,
 * grace, grant, chase, may, target, apple. Endings such as -s, -ed and -ing are added by the code.
 */
const words = (text: string): string[] => text.trim().split(/\s+/);

export const CASE_WORDS: ReadonlySet<string> = new Set(words(`
  a about above abuse accept access accessories accessory accident accidental accordance account accounting accurate
  accurately achieve acknowledge across act action active activity actual ad adapt add addition additional address
  adjust adjustment admin administrator ads adult advance advice advisor affect after again against age agency agent
  aggressive ago agree agreement ahead ai air alarm alert alias alignment all allergy allocate allocation allow almost
  alone along already also alternate alternative always ambiguity ambiguous amend amendment among amount an analog
  analysis analyst analyze anchor and android anger angrily angry animal annotate announce announcement annual anomaly
  anonymous another answer any anyone anything anyway anywhere apartment api apology app appeal appear appearance
  append applicable application apply appoint appointment approach appropriate approval approve approximately arabic
  archive archived are area argument around array arrival arrive article as ascii ask asleep aspect assertion
  assessment asset assign assignee assignment assist assistance assistant associate assume assurance async at attach
  attachment attack attempt attend attention attitude attribute auction aud audience audio audit auth authentication
  author authorization authorize auto automate automatic automatically automation available average avoid await aware
  awareness away awkward aws azure
  baby back backend backfill background backlog backoff backorder backup backward bad badge bag baggage balance ball
  ban bank banner bar barcode bare base baseball baseline basic basically basis basket batch bathroom battery be beach
  beat became because become bed bedroom been beer before began begin behalf behavior behaviour behind being belief
  below benchmark benefit benefits beside best beta better between beyond bicycle bid big bigger biggest bike billing
  bin binary biometric birthday bit bite blank block blog blue board body bogus book booking bookkeeping bookmark
  boolean boot border borrow both bottle bottom bought bounce boundary bowl box branch brand bread break breakfast
  bridge brief briefing bright bring british broadcast broke broken browse browser budget buffer bug build builder
  building bulk bundle burn burst bus business busy but button buy buyer by bypass byte
  cable cache cad cafe cake calculate calculation calculator calendar call callback caller calm came camera campaign
  campus can canadian canary cancel cancellation candidate cannot cant cap capacity capital capture car carbon card
  care career careful carefully cargo carpet carrier carry cart carton cartridge cascade case cash cast casual cat
  catalog catch category cause caution cell celsius center central centre cents certain certainly certificate chain
  chair challenge change changelog channel chaos chapter character charge chargeback charger chart chat chatbot cheap
  cheapest cheat check checkbox checker checklist checkout checksum cheque chf chicken child childhood chinese chip
  chocolate choice choose chosen chunk church churn cinema circle circular citizen city claim class classic
  classification classifier classify classroom clause clean cleanup clear clearance clearly clerk cli click client
  clinic clinical clock clone close closest clothes clothing cloud club cluster coach coat code codebase coffee cold
  collaborate collaborator collect collection college collision colon color colour column combination combine come
  comfortable comma command comment commercial commit commitment commits committee common commonly communication
  community commute compact companies company compare comparison compatible compensate compensation compete
  competition competitor complain complaint complete completion complex compliance complicated component compose
  compress compromise compute computer computing concat concept concern concert conclusion concurrency concurrent
  condition conditional conduct conference confidence confident config configuration configure confirm confirmation
  conflict confuse confusion congratulate connect connection connector consent conservative consider consistency
  consistent consistently console constant constraint construct construction consult consultant consultation consumer
  contact contain container content contest context continue contract contractor contradict contradiction contribute
  contribution contributor control convenient conversation conversion convert cookie cooking cool cooperation
  coordinator copy core corner corporate correct correction correctly correlate corrupt corruption cosmetic cost couch
  could counsel count counter country couple coupon courier course court cousin cover coverage crash crawl create
  creation creator credential credit crew crime crisis criteria critical crm cron cross cruise csv cumulative cup
  curious curl currency current currently curriculum cursor curtain custom customer customize cut cutoff cve cycle
  daily dairy damage dance danger dangerous dark dash dashboard dashboards data database dataset date daughter day
  daylight db dead deadline deadlock deal dealer dear death debate debit debounce debt debug decade decide decimal
  decision deck declaration declare decline decode decrease dedicated dedupe deduplicate deep default defect defence
  defense defer deferred define definition degrade degraded degree delay delegate delete deletion deliver delivery
  demand demo demonstrate dental dentist deny depart department departure depend dependency dependent deploy
  deployment deposit deprecate deprecated depth deputy derive describe description design desire desired desk desktop
  destination destroy detach detail detect detection determine deterministic dev developer development deviation
  device devops diagnose diagnostic diagram dial dialog dialogue dictionary did diesel diet diff difference different
  difficult diffs digest digit digital digits dimension dinner diplomat direct direction directly directory dirty
  disability disable disabled disagree disappear disaster discard disclosure disconnect discontinue discount discover
  discrimination discuss discussion dish disk dispatch display disposal dispute disregard distance distinct distract
  distribute distribution diverse divide division divorce dns do doc docker docs doctor document does dog doll dollar
  domain domestic donate donation done dont door dot double doubt doubtful down downgrade download downstream downtime
  dozen draft drain draw drawer dress drift drink drive driver drop drug dry dual due dummy duplicate duplication
  duration during dust dutch duties duty dynamic
  each ear earlier earliest early earn earth ease easy eat echo economic economy edge edit edition editor editorial
  education educational effect effective efficiency efficient effort egg either elapse elapsed elderly election
  electric electrical electricity electronic element elevator eligibility eligible elite else elsewhere email embargo
  embarrassed embed embedding emergency emoji emotion emotional employee employer employment empty en enable encode
  encoding encounter encourage encrypt encrypted end endpoint enforce enforcement engine engineer engineering english
  enhance enough enquiry enrich enroll enrollment ensure enter enterprise entire entity entrance entries entry enum
  envelope environment epic episode equal equipment equivalent era error escalate escalation escape especially essay
  essential establish estimate ethical ethics eu eur euro european evaluate evaluation even evening event eventual
  ever every everyone everything evidence evil exact exactly exam examination example exceed excellent except
  exception excess excessive exchange excited exclude exclusion exclusive execute execution exempt exhaust exhaustive
  exist existing exit exotic expand expansion expect expectation expense expensive experience experiment expert
  expertise expiration expire expired expiry explain explanation explicit explore explorer export expose exposure
  express expression extend extension external extra extract extraction extreme eye
  fabric face facility fact factor fail failover failure fair faithful fake fall fallback false family fan fancy far
  fashion fast faster fatal father fault faulty favorite favour favourite feature february federal fee feed feedback
  feel fell felt fetch few fiction field fifth figure file fill filter final finally finance financial find fine
  finger finish finite fire firewall firmware first fiscal fish fit fitness five fix fixture flag flaky flash flat
  flavor flavour flexible flicker flight float flood flooded floor flow flower fluid flying focus fold folder follow
  followup food foot football for forbidden force forecast foreground foreign forever forget forgot forgotten form
  formal format former formula fortnight forty forward found foundation four fourth fraction fragment frame framework
  fraud fraudulent free freeze freight french frequency frequent fresh friday friend friendly from front frontend
  frozen fruit frustrate frustrated frustration fuel fulfil fulfill fulfillment full fully fun function functional
  fund funeral furniture further future fuzzy
  gallery gambling game gaming gap garage garbage garden gas gate gateway gather gbp gdpr gear gender general generate
  generation generic genre genuine german get giant gift girl github gitlab give given glass global globe gmail go
  goal going gold golden gone good goods got gps gpt grade gradual graduate grammar graph graphic gratitude great
  greet greeting grid groceries grocery gross ground group grow growth guarantee guard guess guest guidance guide
  guideline
  habit hack had hair half hallucinate hallucination halt hand handle handler handoff handover hang happen happy hard
  hardware has hash hat hate have header headline headphones health healthcare healthy hear hearing heart heating
  heavy height held hello help helpful her here hidden hierarchy high higher highest him hint hire his history hit
  hobby hold holder hole holiday home homework honest hook hop horizontal horror hospital host hostile hot hotel
  hotfix hour hourly house household how html http https huge human humor hundred hung hungry hurry husband hybrid
  ice icon id idea ideal idempotency idempotent idempotently identical identifier identify identity idle if ignore
  illegal illness image imagine immediate immediately immigration immutable impact impatient implement implementation
  implication implicit implied import important impossible impression improper improve in inaccurate inactive inbound
  inbox incentive incident include incoming incomplete inconsistent incorrect incorrectly increase incremental
  independent index indicate indicator indirect individual indoor industry infer inference inferred infinite influence
  info informal information infrastructure initial inject injection injury inline inner innocent innovation innovative
  input inquiry inr insensitive insert inside insight insist inspect inspection inspector install installation
  installment instance instant instead instruction instructor instrument insufficient insult insurance int integer
  integrated integration intellectual intelligence intended intent intention interaction interactive interest
  interested interesting interface intermediate internal international internationalization internet interpret
  interpretation interrupt interval interview into intro introduce introduction invalid invasion inventory invest
  investigate investigation investment investor invisible invitation invite invoice invoke involve io ios iphone iron
  irregular irrelevant is island isolate isolated isolation issue it italian item iteration itinerary its
  jacket jailbreak january japanese java javascript jeans jewellery jewelry jira job join joke jpy js json jsx judge
  judgment july jump junior jury just
  kanban keep kept kernel key keyboard keyword kid kill kilo kilometer kind kindly kitchen knew know knowledge known
  korean kubernetes
  lab label labor laboratory lack lamp land landlord language laptop large larger largest laser last lasting late
  latency later latest launch laundry lawsuit lawyer layer layout lazy lead leader leading leaflet leak leap learn
  lease least leave lecture ledger left leftover leg legacy legal legend legitimate length lens less lesson letter
  level liability library license life lifecycle lifetime lift light like likely limit line linear link linked lint
  linter linting liquid list listing literal literature litigation live llm llms load loan local locale localhost
  locate location lock lockout log logic logical login logistics logo logout long longer longest look lookup loop lose
  loss lost lot loud low lower lowercase lowest loyalty lucky luggage lunch lying
  machine macro made magazine magic mail mailbox main maintain maintenance major make maker malformed malicious mall
  manage managed management manager mandate mandatory manifest manner manual manually manufacturer many map mapping
  margin market marketing marriage married mask master match material math maths matrix mattress mature maximum maybe
  me meal mean meanwhile measure mechanical mechanism media medical medication medicine medium meet meeting member
  membership memory mental mention menu merchant merge message met meta metadata metal meter method metric mfa middle
  midnight midweek might migrate migration mild military milk million mime mind mini minimal minimum minor minority
  minute mirror misclassified misconfigured misdelivered mislabeled misleading mismatch misread misroute misrouted
  miss missed missing misspelled misspelling misspelt mistake mistaken mistyped misunderstand misused mix mixed
  mixture mobile mock modal mode model modem moderate moderation modern modification modify module moment monday money
  monitor monorepo month monthly moral more morning mortgage most mother mount mouse mouth move movie much multi
  multilingual multiple multistep multiturn museum music must mutate mutation mute mutual my mystery
  naive name narrative narrow nation national nationality native natural navigate near nearby nearest nearly necessary
  need needle negate negation negative negotiate neighbor neighbour neither nerve nest nested net network networking
  neutral never new newer newest newline news newsletter next nice night nine no nobody noise noisy noncompliant
  noncritical none nonexistent nonrefundable nonsense nonstandard noop norm normal normally north not note notebook
  nothing notice notification notify noun novel november now npm nuance nudge null nullable number numeric nurse
  nursery nzd
  oauth object objection objective obligation observation observe obsolete obtain obvious occasion occasional
  occupation occupied occur occurrence october odd of off offboarding offence offend offensive offer offers office
  official offline offset often oh ok okay old older oldest omission omit omitted on onboard onboarding oncall once
  one ongoing online only onto op open opener opening operate operation operator opinion opponent opportunity opposite
  ops opt optimistic optimize option optional or oral orange order ordinary organization origin original orphan
  orphaned other otherwise our out outage outbound outcome outdated outdoor outer outgoing outlier outline output
  outreach outside outstanding oven over overage overall overbook overbooked overcharge overcharged overdose overdraft
  overdue overflow overheat overlap overload overlong overnight overpaid overpayment override overseas overtime
  overview overwrite own owned owner ownership oxygen
  pack package page paginate pagination paid paint painting pair panic pants paper paragraph parallel param parameter
  parcel parent parents parking parse parser part partial participant particular particularly partner partnership
  party pass passenger passive passport password past paste patch patchset path patient patiently pattern pause pay
  payer payload payment payout paypal payroll pdf peaceful peak pen penalty pencil pending pension people per percent
  percentage perfect perfectly perform performance period permanent permanently permission permit persist person
  personal personalized persuade pet petrol pharmacy phase philosophy phishing phone photo photograph phrase physical
  physician piano pick pickle pickup picture piece pii pill pillow pilot pin ping pipeline pipelines pizza place
  placeholder placement plain plan plane plant plate platform play player pleasant please pledge plenty pln plug
  plugin plumber plural plus pm pocket podcast poem point poison policies policy polite politely political politics
  poll pollution pool poor pop popular popup port portal portion portuguese position positive possibility possible
  possibly post postage postal postcode poster postgres postpone potential pound powder power pr practice precision
  prefer preference prefix premium preorder prepaid prepare presale prescribe prescription presence present
  presentation preserve press pressure pretend pretty prevent prevention preview previous previously price pricing
  primary principal principle print printer prior priority privacy private privilege prize pro probably probe problem
  procedure process processing processor procurement produce product production productivity professional professor
  profile profit program programmer programming progress progressive prohibited project promise promo promotion prompt
  prompted pronoun proof property proposal propose proposed protect protected protocol provide provider provision
  proxy prs psychology public publication publish pull pump punctuation puppy purchase purge purple purpose push put
  puzzle py
  qa qualification qualified qualify quality quantity quarantine quarter quarterly query question queue quick quickly
  quiet quietly quit quiz quota quotation quote
  race radar radio rag railway rain raise ram ran random range rank rapid rare rarely rate rated rating ratio rational
  raw reach react reaction read readable reader readonly ready real realistic reality really realtime reason
  reasonable reasoning reassign reassure rebase rebate rebook reboot recall receipt receive receiver recent recently
  recipe recipient recognise recognition recognize recommend recommendation reconcile record recording recover
  recovery recreate recruit recruiter recruitment recurring recursive recycle red redact redirect redis reduce
  reduction redundant refactor refactoring refer referee reference referral refill reflect reform refresh refrigerator
  refund refundable refusal refuse regardless regex region register registration regression regressions regret regular
  regulation regulatory reimburse reimbursement reinstate reject rejection relate related relation relationship
  relative relax relay release relevant reliability relief religion religious reluctant remain remind reminder remote
  removal remove render renew renewal rent rental reopen reorder repair repeat repeated replace replacement replay
  replica replied reply repo report repository represent representation representative reprint reproduce reputation
  request require requirement reroute resale reschedule research resend reservation reserve reset residence resident
  resign resist resistance resolution resolve resource respect respond response responsibility responsible rest
  restaurant restock restore restrict restricted restriction restructure resubmit result resume retail retain retake
  retention retire retract retrain retriable retrieval retrieve retry return returnable reuse reveal revenue reversal
  reverse revert review reviewer revise revision revoke reward rewrite rfc rhyme ride right ring riot risk risky robot
  robust rock role rollback rolling rollout rollover roof room root rope rotate rotation rough round route router
  routine routing row rpc rubber rude rugby rule run runner running runtime rush russian
  sad sadly safe safely safety said sail salad salary sale salesforce salt same saml sample sandbox sandboxed sanitize
  sanity sarcasm sarcastic satellite satisfaction satisfied saturday sauce save saving say scale scam scan scenario
  schedule schema scholarship school schooling science scientific scientist scooter scope score scoring scratch screen
  screening screenshot script scroll scrum sculpture sdk seal sealed search season seasonal seat seating second
  secondary secret section sector secure security see seed seek seen segment sek select selection selector self selfie
  sell seller semantic seminar send sender senior sensible sensitive sensor sent sentence sentiment sentimental seo
  separate separately separator september sequel sequence sequential serial series serious seriously serve server
  service session set settle settlement setup sev seven several severe severity shadow shall shampoo shape shard share
  shared shareholder she sheet shelf shelter shift ship shipment shipped shipping shirt shock shoe shoot shop shopper
  shopping short shortage shorter shortest should shoulder shout show shower shown shut shutdown shy sibling sick side
  sidebar sign signal signature signed significant signup silence silent silently silly similar simple simplified
  simply simulate simulated simulation simultaneous since sincere sing single singular sink sir sister site sitemap
  situation six size skeptical sketch skill skin skip sla slack slang sleep slice slide slightly slip slogan slot slow
  slowly small smaller smallest smart smell smile smoke smooth smoothly sms snack snapshot snow so soap soccer social
  socket sofa soft software solar sold solid solution solve some someone something sometimes song soon sophisticated
  sorry sort sound sour source south southern space spam span spanish spare speak speaker special specialist specially
  specific specification specify spectacular speech speed spell spelling spelt spend spike spiral spirit split spoken
  sponsor spoon sport sports spot spray spreadsheet spreadsheets spring sprint sql squad square ssl sso stability
  stable stack stacktrace stadium staff stage stair stale stalled stamp stand standard standby standup star start
  startup starve state statement static station statistic statistical statistics status stay steady steal steam steel
  step stereo stick sticky still stock stolen stomach stop stopped storage store storm story straight straightforward
  strain stranded strange stranger strategic strategy stream streaming stress strict strictly strike string stringent
  strip stripe strong strongly structural structure structured stub stubborn stuck student studio stuff stupid style
  stylish sub subcategory subfolder subject submission submit submitted subordinate subscribe subscriber subscription
  subset substitute subtask subtle subtotal suburb succeed success successful successfully successive such sudden
  sufficient sugar suggest suggestion suitable suitcase suite sum summarize summary summit sunday super superior
  supermarket superseded supervisor supplier supply support suppose supposed suppress surcharge sure surface surgery
  surplus surprise surrender surrounding survey suspect suspend suspended suspension suspicious swap sweet swim switch
  symbol symptom sync syndrome syntax synthetic system
  table tablet tag tail take taken takeover tale talent talk tall tamper tampered tangent tank tariff task taste tax
  taxes taxi tea teach teacher team tech technical technician teenager telephone television tell temperature template
  temporal temporarily temporary tempt ten tenancy tenant tense tension term terminal terminate termination terrible
  territory terrorism test tester text than thank that the theatre theft their them theme then theory therapy there
  these they thick thief thin thing think third thirteen thirty this thorough those though thought thousand thread
  threat threatening three threshold throttle through throughout throughput throw thumb thursday thus ticket tidy tie
  tier tight time timeline timely timeout timer timestamp timezone tiny tip tire tired title tls to today together
  toggle token told tolerance tolerate toll tomato tomorrow tone tongue tonight too tool top topic topping total touch
  tough tour tourist toward towel tower town toxic toy track tracker tracking trade trademark tradition traditional
  traffic tragic trail trailer trailing train trained trainer training transaction transcribe transcript transcription
  transfer transform transient transit transition translate translation transmit transparent transport trap travel
  traveler traveller treasure treat treatment tree trend triage triaged trial trick tricky trigger trim trip triple
  trivial trolley trouble troubleshoot truck true truncate truncated trust trustworthy truth try ts tsx tuesday tune
  turn tutorial twelve twenty twice twin twitter two type typecheck typed typescript typical typing typo tyre
  uat ugly ui uk ultimate ultra umbrella unable unacceptable unanswered unapproved unassigned unattended unauthorized
  unavailable unaware unblock unbooked uncertain unchanged unclear uncommon unconfirmed undecided undefined
  undeliverable undelivered under underpaid understand understanding understood undo undocumented uneven unexpected
  unfair unfamiliar unfinished unfortunately unhandled unhappy unhelpful unicode uniform uninstall uninsured
  unintended union unique uniquely unit unittest unity universal university unknown unless unlikely unlimited unlisted
  unlock unnecessary unofficial unopened unordered unpack unpaid unpleasant unpopular unprocessed unprotected
  unpublished unread unreadable unrealistic unreasonable unrecognized unregistered unrelated unreliable unresolved
  unresponsive unrestricted unsafe unsigned unsolicited unspecified unstable unstructured unsubscribe unsuccessful
  unsuitable unsupported unsure until untrusted unusable unused unusual unverified unwanted unwilling unzip up update
  upgrade upload upper uppercase upsell upset upstream urban urgency urgent uri url us usable usage usd use used
  useful user username usual usually utc utf utilities utility utterance
  vacation vaccine vacuum vague vaguely valid validate validation validator validity valuable valuation value vanish
  variable variance variant variation variety various vat vegan vegetarian vehicle vendor venue verb verbal verbose
  verdict verification verified verify version versus vertical very vet via viable vice video view villa village
  violate violation violence vip viral virtual virtually virus visa visible visit visitor visually vital vitamin
  vocabulary voice void volume vote voucher vowel vpn vps vs vulnerability vulnerable
  wage wait waiter waitlist wake walk wall wallet want war wardrobe warehouse warm warn warning warranty was wash
  washing waste watch water watermark wave way weak weakness wealth weapon wear weather web webhook website wedding
  wednesday week weekday weekend weekly weight weird welcome welfare well went were west what whatever wheel
  wheelchair when where whether which while whitespace who whole wholesale why wide widely widget width wife wifi wiki
  wildcard win window windows wine winner wipe wire wireless wish with withdraw withdrawal withdrawn within without
  witness wizard woman women won wonder wont wooden word wording work worker workflow workspace workspaces world
  worldwide worried worry worse worst worth would wrap wrapper wrist write writer writing written wrong wrongly wrote
  xml
  yaml yard year yearly yellow yes yesterday yet yoga you younger your youth
  zebra zendesk zero zip zone
`));

/** Listed on their own these are private or unclear, so they count only inside the phrase. */
export const CASE_PHRASES: readonly string[] = [
  "b 2 b", "b 2 c", "a b test", "q and a", "r and d", "n a", "x ray", "e mail", "e commerce", "t shirt", "o clock", "grace period", "mark as", "mark all",
  "grant access", "grant permission", "bill payment", "chase payment",
];
