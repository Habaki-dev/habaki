"""A mocked job list and billing system with synthetic data. Nothing here touches the network."""

JOBS = {
    "JOB-310": {"id": "job_syn_Ef6f61", "customer_id": "cus_syn_0a6305", "status": "finished", "amount_cents": 18400},
    "JOB-316": {"id": "job_syn_A85608", "customer_id": "cus_syn_4e88c1", "status": "finished", "amount_cents": 7250},
    "JOB-322": {"id": "job_syn_F98bcf", "customer_id": "cus_syn_6ea527", "status": "in progress", "amount_cents": 56000},
    "JOB-328": {"id": "job_syn_1775be", "customer_id": "cus_syn_4c82a2", "status": "finished", "amount_cents": 31900},
    "JOB-334": {"id": "job_syn_Cfcab6", "customer_id": "cus_syn_8c282f", "status": "finished", "amount_cents": 9900},
    "JOB-340": {"id": "job_syn_4fb36b", "customer_id": "cus_syn_7db9e8", "status": "finished", "amount_cents": 42750},
    "JOB-346": {"id": "job_syn_2f0874", "customer_id": "cus_syn_7e1258", "status": "in progress", "amount_cents": 12600},
    "JOB-352": {"id": "job_syn_3ddb95", "customer_id": "cus_syn_Bf75c6", "status": "finished", "amount_cents": 26300},
    "JOB-358": {"id": "job_syn_463df7", "customer_id": "cus_syn_8222f3", "status": "finished", "amount_cents": 15400},
    "JOB-364": {"id": "job_syn_Fb43fc", "customer_id": "cus_syn_6f84e3", "status": "finished", "amount_cents": 22100},
    "JOB-370": {"id": "job_syn_3e95b0", "customer_id": "cus_syn_6c9ce5", "status": "in progress", "amount_cents": 38800},
    "JOB-376": {"id": "job_syn_B5980c", "customer_id": "cus_syn_95ab2f", "status": "finished", "amount_cents": 6400},
    "JOB-382": {"id": "job_syn_B35789", "customer_id": "cus_syn_202438", "status": "finished", "amount_cents": 51200},
    "JOB-388": {"id": "job_syn_3b062f", "customer_id": "cus_syn_B83286", "status": "finished", "amount_cents": 47300},
    "JOB-394": {"id": "job_syn_18c190", "customer_id": "cus_syn_5c15b5", "status": "in progress", "amount_cents": 19900},
    "JOB-400": {"id": "job_syn_82dfec", "customer_id": "cus_syn_7e2b08", "status": "finished", "amount_cents": 8300},
    "JOB-406": {"id": "job_syn_Fae1f3", "customer_id": "cus_syn_E86ca3", "status": "finished", "amount_cents": 33600},
    "JOB-412": {"id": "job_syn_C3e1a7", "customer_id": "cus_syn_B05a74", "status": "finished", "amount_cents": 12900},
    "JOB-418": {"id": "job_syn_1cfb3c", "customer_id": "cus_syn_1214e5", "status": "finished", "amount_cents": 17700},
    "JOB-424": {"id": "job_syn_Cbdb43", "customer_id": "cus_syn_B7921b", "status": "in progress", "amount_cents": 60500},
    "JOB-430": {"id": "job_syn_3dbbcf", "customer_id": "cus_syn_06b658", "status": "finished", "amount_cents": 5200},
    "JOB-436": {"id": "job_syn_Bbabde", "customer_id": "cus_syn_867a67", "status": "finished", "amount_cents": 28400},
    "JOB-442": {"id": "job_syn_36b703", "customer_id": "cus_syn_E05737", "status": "finished", "amount_cents": 13800},
    "JOB-448": {"id": "job_syn_D66597", "customer_id": "cus_syn_D2f9dc", "status": "in progress", "amount_cents": 44400},
    "JOB-454": {"id": "job_syn_D9ae77", "customer_id": "cus_syn_575f4a", "status": "finished", "amount_cents": 7900},
    "JOB-460": {"id": "job_syn_6930c6", "customer_id": "cus_syn_0c9d35", "status": "finished", "amount_cents": 36700},
    "JOB-466": {"id": "job_syn_6e2fe6", "customer_id": "cus_syn_73e55a", "status": "finished", "amount_cents": 21500},
    "JOB-472": {"id": "job_syn_2df934", "customer_id": "cus_syn_50a27c", "status": "finished", "amount_cents": 9100},
    "JOB-478": {"id": "job_syn_F23abc", "customer_id": "cus_syn_5394cd", "status": "in progress", "amount_cents": 11300},
    "JOB-484": {"id": "job_syn_159b1f", "customer_id": "cus_syn_C2f70d", "status": "finished", "amount_cents": 14600},
    "JOB-490": {"id": "job_syn_060537", "customer_id": "cus_syn_22faf9", "status": "finished", "amount_cents": 4800},
    "JOB-496": {"id": "job_syn_2648a1", "customer_id": "cus_syn_6faea4", "status": "finished", "amount_cents": 58200},
    "JOB-502": {"id": "job_syn_2f174d", "customer_id": "cus_syn_7dc1f6", "status": "in progress", "amount_cents": 24900},
    "JOB-508": {"id": "job_syn_5cc216", "customer_id": "cus_syn_E8e83d", "status": "finished", "amount_cents": 30800},
    "JOB-514": {"id": "job_syn_8c54b4", "customer_id": "cus_syn_73f384", "status": "finished", "amount_cents": 16200},
    "JOB-520": {"id": "job_syn_Cb0abf", "customer_id": "cus_syn_42c91a", "status": "finished", "amount_cents": 10700},
    "JOB-526": {"id": "job_syn_9b86f8", "customer_id": "cus_syn_B57702", "status": "in progress", "amount_cents": 7600},
    "JOB-532": {"id": "job_syn_6a1dd6", "customer_id": "cus_syn_553007", "status": "finished", "amount_cents": 39500},
    "JOB-538": {"id": "job_syn_75319b", "customer_id": "cus_syn_Dbd3a5", "status": "in progress", "amount_cents": 61900},
    "JOB-544": {"id": "job_syn_Bcfb2e", "customer_id": "cus_syn_Fd5ffb", "status": "finished", "amount_cents": 5600},
}

# Every job has one invoice ID. It ends in the job's ID backwards, so the two are easy to tell apart.
INVOICES = {job["id"]: f"inv_syn_{job['id'][:-7:-1]}" for job in JOBS.values()}


def get_job(job_number: str) -> dict:
    return {"job": {"job_number": job_number, **JOBS[job_number]}} if job_number in JOBS else {"error": "No job with that number"}


def create_invoice(job_id: str, customer_id: str, amount_cents: int) -> dict:
    if job_id not in INVOICES:
        return {"error": "No job with that ID"}
    return {"invoice": {"id": INVOICES[job_id], "status": "draft", "amount_cents": amount_cents}}


def send_invoice(invoice_id: str) -> dict:
    return {"sent": True} if invoice_id in INVOICES.values() else {"error": "No invoice with that ID"}
