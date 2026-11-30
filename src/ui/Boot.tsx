import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { useStore } from '../store'

/**
 * The start-up sequence — a staggered letter reveal.
 *
 * Previously the whole wordmark faded in as one block; now each letter of
 * M.O.N.D.A.Y arrives on its own, left to right, with a short delay. The
 * dots between the letters punch in a beat after their trailing letter so
 * the name resolves as a sequence rather than a single fade — a boot, not
 * a title card. The hand-off in App.tsx waits ~4s to match.
 */

const LETTERS = ['M', 'O', 'N', 'D', 'A', 'Y']

export function Boot() {
  const phase = useStore((s) => s.phase)
  const [t, setT] = useState(0)

  useEffect(() => {
    if (phase !== 'boot') {
      setT(0)
      return
    }
    const start = Date.now()
    setT(0)
    const id = setInterval(() => setT(Date.now() - start), 50)
    return () => clearInterval(id)
  }, [phase])

  if (phase !== 'boot') return null

  return (
    <AnimatePresence>
      <motion.div
        className="boot"
        initial={{ opacity: 1 }}
        exit={{ opacity: 0, filter: 'blur(10px)' }}
        transition={{ duration: 0.6 }}
      >
        <div className="boot-name-wrap">
          <div className="boot-name-text" aria-label="MONDAY">
            {LETTERS.map((ch, i) => (
              <span key={i} className="boot-letter-group">
                <motion.span
                  className="boot-letter"
                  initial={{ opacity: 0, filter: 'blur(14px)', y: 6 }}
                  animate={{ opacity: 1, filter: 'blur(0px)', y: 0 }}
                  transition={{
                    duration: 0.45,
                    delay: 0.15 + i * 0.22,
                    ease: 'easeOut',
                  }}
                >
                  {ch}
                </motion.span>
                {i < LETTERS.length - 1 && (
                  <motion.span
                    className="boot-dot"
                    initial={{ opacity: 0, scale: 0.4 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={{
                      duration: 0.28,
                      delay: 0.32 + i * 0.22,
                      ease: 'easeOut',
                    }}
                  >
                    .
                  </motion.span>
                )}
              </span>
            ))}
          </div>
          {/* A thin progress bar that fills while the letters arrive, so the
              boot has a sense of time passing instead of sitting still. */}
          <motion.div
            className="boot-progress"
            initial={{ scaleX: 0 }}
            animate={{ scaleX: Math.min(1, t / 3400) }}
            transition={{ ease: 'linear', duration: 0.1 }}
          />
        </div>
      </motion.div>
    </AnimatePresence>
  )
}
