import Darwin
import Foundation

struct MobileDictationClock {
    let defaults: UserDefaults
    let now: () -> Date
    let continuous: () -> TimeInterval

    func reading() -> Date {
        let name = "mobile-dictation-clock-v1"
        let wall = now().timeIntervalSinceReferenceDate
        let uptime = continuous()
        let logical: TimeInterval
        if let last = defaults.array(forKey: name) as? [Double], last.count == 3 {
            let elapsed = uptime >= last[1] ? uptime - last[1] : max(uptime, wall - last[0])
            logical = last[2] + elapsed
        } else {
            logical = wall
        }
        defaults.set([wall, uptime, logical], forKey: name)
        return Date(timeIntervalSinceReferenceDate: logical)
    }
}
