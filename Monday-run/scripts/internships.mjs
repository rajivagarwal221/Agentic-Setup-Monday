import { readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

const output = new URL('../public/internships.html', import.meta.url)
const roles = [
  { city: 'Mumbai', company: 'LeelaRam Technologies', title: 'Software Development Intern', url: 'https://www.leelaramtechnologies.com/careers/software-development-intern', board: 'https://www.leelaramtechnologies.com/careers', fit: 'React or Next.js project, Git and JavaScript', terms: 'Hybrid, three months', pay: '₹15,000–20,000/month' },
  { city: 'Pune', company: 'Navellar', title: 'MERN Stack Intern', url: 'https://navellar.com/careers/mern-stack-intern', board: 'https://navellar.com/careers', fit: 'React, Node.js, APIs and databases', terms: 'Hybrid', pay: 'See employer for stipend' },
  { city: 'Bengaluru', company: 'Alehar', title: 'AI & Software Engineering Intern', url: 'https://www.alehar.com/about/careers/tech-intern', board: 'https://www.alehar.com/about/careers', fit: 'Building data and AI tools for business workflows', terms: 'Full time, two to four months', pay: '₹30,000/month' },
]

const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

async function check(role) {
  const response = await fetch(role.board, { signal: AbortSignal.timeout(12000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const html = await response.text()
  const links = [...html.matchAll(/<a\b[^>]*?\shref\s*=\s*["']([^"']+)["']/gi)]
  if (!links.length) throw new Error('Unrecognised careers page')
  const listed = links.some(([, href]) => {
    try { return new URL(href, response.url).href.split(/[?#]/)[0].replace(/\/$/, '') === role.url }
    catch { return false }
  })
  return listed ? 'Listed on employer careers page' : 'Listing link absent on latest check'
}

const snapshot = process.argv.includes('--initial-snapshot')
let successes = 0
const rows = await Promise.all(roles.map(async role => {
  let status
  if (snapshot) status = 'Employer listing reviewed 29 November 2026'
  else {
    try { status = await check(role); successes++ }
    catch (error) { status = 'Check unavailable'; console.error(role.company, error.message) }
  }
  return `<tr><td>${escape(role.city)}</td><td><a href="${escape(role.url)}">${escape(role.title)}</a><br>${escape(role.company)}</td><td>${escape(role.fit)}</td><td>${escape(role.terms)}<br>${escape(role.pay)}</td><td>${escape(status)}</td></tr>`
}))

if (!snapshot && !successes) {
  console.error('All employer checks failed. The saved shortlist was preserved.')
  process.exitCode = 1
} else {
  if (snapshot && await readFile(output).then(() => true, () => false)) throw new Error('A saved shortlist already exists.')
  const date = snapshot ? '29 November 2026' : new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST'
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Monday internship shortlist</title><style>body{font:17px/1.5 system-ui;margin:5vw;color:#192d3b}table{border-collapse:collapse}td,th{padding:12px;text-align:left;border-bottom:1px solid #ccd5dc;vertical-align:top}a{color:#005683}.scroll{overflow-x:auto}</style><h1>Internship shortlist</h1><p>Listing check: ${escape(date)}. These three employer leads were selected on 29 November 2026. Check the employer page for current terms and deadlines.</p><div class="scroll"><table><thead><tr><th>City</th><th>Role and employer</th><th>Skills or focus</th><th>Published terms</th><th>Listing status</th></tr></thead><tbody>${rows.join('')}</tbody></table></div></html>`
  const temporary = new URL(output.href + '.' + randomUUID())
  await writeFile(temporary, html, 'utf8')
  await rename(temporary, output)
  console.log('Saved public/internships.html')
}
