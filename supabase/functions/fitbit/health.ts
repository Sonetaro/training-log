// Return daily values only. Never pass Google responses, source IDs or credentials to MCP.
const root = 'https://health.googleapis.com/v4/users/me/dataTypes/'
const day = 86400000
type Daily = {
  date: string
  sleep_minutes?: number
  deep_minutes?: number
  light_minutes?: number
  rem_minutes?: number
  resting_bpm?: number
  hrv_rmssd_ms?: number
}
type Point = {
  sleep?: {interval?: {endTime?:string, endUtcOffset?:string}, summary?: {
    minutesAsleep?:string, stagesSummary?: {type:string,minutes:string}[]
  }}
  dailyRestingHeartRate?: {date:Calendar,beatsPerMinute:string}
  dailyHeartRateVariability?: {date:Calendar,averageHeartRateVariabilityMilliseconds?:number}
}
type Calendar = {year:number,month:number,day:number}
function valid(s:string) {
  return typeof s==='string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().slice(0,10)===s
}
export function validRange(from:string,to:string) {
  return valid(from) && valid(to) && from<=to && Date.parse(to)-Date.parse(from)<=30*day
}
function dateOf(value?:Calendar) {
  return value ? [value.year,String(value.month).padStart(2,'0'),String(value.day).padStart(2,'0')].join('-') : ''
}
function wakeDay(interval?:{endTime?:string,endUtcOffset?:string}) {
  if (!interval?.endTime) return ''
  // Daily rest and HRV use the wearer's local calendar, as do sleep end-time filters.
  const at = Date.parse(interval.endTime)
  const offset = interval.endUtcOffset
  if (!Number.isFinite(at) || (offset && !/^-?\d+s$/.test(offset))) return ''
  if (!offset) return interval.endTime.slice(0,10)
  return new Date(at+Number(offset.slice(0,-1))*1000).toISOString().slice(0,10)
}
function measured(value:unknown):value is string|number {
  return (typeof value==='number' || (typeof value==='string' && value.trim()!=='')) &&
    Number.isFinite(Number(value)) && Number(value)>=0
}
export async function readDays(access:string,from:string,to:string,allowed:{sleep:boolean,vitals:boolean}) {
  if (!validRange(from,to)) throw Error('invalid')
  const end=new Date(Date.parse(to)+day).toISOString().slice(0,10)
  const days=new Map<string,Daily>()
  function record(date:string) {
    if (!valid(date) || date<from || date>to) return
    if (!days.has(date)) days.set(date,{date})
    return days.get(date)!
  }
  function add(p:Point,type:string) {
    if(type==='sleep') {
      const s=p.sleep?.summary
      if(!s || !measured(s.minutesAsleep)) return
      const d=record(wakeDay(p.sleep?.interval))
      if(!d) return
      d.sleep_minutes=(d.sleep_minutes??0)+Number(s.minutesAsleep)
      for(const part of s.stagesSummary??[]) {
        const key=part.type==='DEEP'?'deep_minutes':part.type==='LIGHT'?'light_minutes':part.type==='REM'?'rem_minutes':null
        if(key && measured(part.minutes)) d[key]=(d[key]??0)+Number(part.minutes)
      }
    } else if(type==='daily-resting-heart-rate') {
      const value=p.dailyRestingHeartRate
      if(!value || !measured(value.beatsPerMinute)) return
      const d=record(dateOf(value.date))
      if(d) d.resting_bpm=Number(value.beatsPerMinute)
    } else {
      const value=p.dailyHeartRateVariability
      if(!value || !measured(value.averageHeartRateVariabilityMilliseconds)) return
      const d=record(dateOf(value.date))
      if(d) d.hrv_rmssd_ms=value.averageHeartRateVariabilityMilliseconds
    }
  }
  async function read(type:string) {
    const field=type==='sleep'?'sleep.interval.civil_end_time':type.replaceAll('-','_')+'.date'
    const url=new URL(root+type+'/dataPoints:reconcile')
    url.searchParams.set('filter',field+' >= "'+from+'" AND '+field+' < "'+end+'"')
    url.searchParams.set('pageSize','25')
    const visited=new Set<string>()
    for(let n=0;n<16;n++) {
      const response=await fetch(url,{headers:{Authorization:'Bearer '+access},redirect:'error',signal:AbortSignal.timeout(8000)})
      if(!response.ok) throw Error([401,403].includes(response.status)?'google_permission':response.status===429?'limited':'google_data')
      const data=await response.json()
      if(!data || typeof data!=='object' || data.error || (data.dataPoints!==undefined && !Array.isArray(data.dataPoints))) throw Error('google_data')
      for(const point of data.dataPoints??[]) add(point,type)
      if(!data.nextPageToken) return
      if(visited.has(data.nextPageToken)) break
      visited.add(data.nextPageToken)
      url.searchParams.set('pageToken',data.nextPageToken)
    }
    throw Error('limited')
  }
  const types=[...(allowed.sleep?['sleep']:[]),...(allowed.vitals?['daily-resting-heart-rate','daily-heart-rate-variability']:[])]
  await Promise.all(types.map(read))
  return [...days.values()].sort((a,b)=>a.date.localeCompare(b.date))
}
