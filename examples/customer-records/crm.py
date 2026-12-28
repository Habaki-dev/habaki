"""A mocked customer database with synthetic customers. Nothing here touches the network."""

CUSTOMERS = {
    "ines@example.com": {"id": "cus_syn_B4ce92", "name": "Ines Duarte", "phone": "+44 7700 900101", "city": "Leeds"},
    "tomasz@example.com": {"id": "cus_syn_7f5ebd", "name": "Tomasz Lis", "phone": "+44 7700 900102", "city": "York"},
    "aiko@example.com": {"id": "cus_syn_2d927a", "name": "Aiko Mori", "phone": "+44 7700 900103", "city": "Bath"},
    "dele@example.com": {"id": "cus_syn_6c4452", "name": "Dele Ojo", "phone": "+44 7700 900104", "city": "Hull"},
    "marta@example.com": {"id": "cus_syn_Eaee6d", "name": "Marta Ruiz", "phone": "+44 7700 900105", "city": "Derby"},
    "ravi@example.com": {"id": "cus_syn_258143", "name": "Ravi Nair", "phone": "+44 7700 900106", "city": "Truro"},
    "lena@example.com": {"id": "cus_syn_F33232", "name": "Lena Vogt", "phone": "+44 7700 900107", "city": "Perth"},
    "omar@example.com": {"id": "cus_syn_Baac7d", "name": "Omar Said", "phone": "+44 7700 900108", "city": "Ely"},
    "sofia@example.com": {"id": "cus_syn_82001e", "name": "Sofia Berg", "phone": "+44 7700 900109", "city": "Ripon"},
    "liam@example.com": {"id": "cus_syn_63a9ea", "name": "Liam Walsh", "phone": "+44 7700 900110", "city": "Stroud"},
    "noor@example.com": {"id": "cus_syn_6d3564", "name": "Noor Aziz", "phone": "+44 7700 900111", "city": "Wells"},
    "pavel@example.com": {"id": "cus_syn_27a949", "name": "Pavel Novak", "phone": "+44 7700 900112", "city": "Leeds"},
    "greta@example.com": {"id": "cus_syn_4db532", "name": "Greta Holm", "phone": "+44 7700 900113", "city": "Corby"},
    "kofi@example.com": {"id": "cus_syn_8578bb", "name": "Kofi Mensah", "phone": "+44 7700 900114", "city": "Poole"},
    "mei@example.com": {"id": "cus_syn_5a71a3", "name": "Mei Tan", "phone": "+44 7700 900115", "city": "Luton"},
    "hugo@example.com": {"id": "cus_syn_E01891", "name": "Hugo Petit", "phone": "+44 7700 900116", "city": "Hove"},
    "zara@example.com": {"id": "cus_syn_Bd09c4", "name": "Zara Khan", "phone": "+44 7700 900117", "city": "Bury"},
    "ivan@example.com": {"id": "cus_syn_13a02d", "name": "Ivan Petrov", "phone": "+44 7700 900118", "city": "Rugby"},
    "beth@example.com": {"id": "cus_syn_0ac8a7", "name": "Beth Cole", "phone": "+44 7700 900119", "city": "Wigan"},
    "samir@example.com": {"id": "cus_syn_B5ee6b", "name": "Samir Haddad", "phone": "+44 7700 900120", "city": "Epsom"},
    "clara@example.com": {"id": "cus_syn_Cfd7e5", "name": "Clara Diaz", "phone": "+44 7700 900121", "city": "Crewe"},
    "jonas@example.com": {"id": "cus_syn_70f901", "name": "Jonas Beck", "phone": "+44 7700 900122", "city": "Leigh"},
    "amina@example.com": {"id": "cus_syn_3f6e79", "name": "Amina Yusuf", "phone": "+44 7700 900123", "city": "Goole"},
    "piotr@example.com": {"id": "cus_syn_Fdbe5e", "name": "Piotr Zak", "phone": "+44 7700 900124", "city": "Hexham"},
    "yuki@example.com": {"id": "cus_syn_95fa2f", "name": "Yuki Sato", "phone": "+44 7700 900125", "city": "Otley"},
    "nora@example.com": {"id": "cus_syn_003f74", "name": "Nora Lind", "phone": "+44 7700 900126", "city": "Barry"},
    "emil@example.com": {"id": "cus_syn_9ce3a3", "name": "Emil Kraus", "phone": "+44 7700 900127", "city": "Deal"},
    "leila@example.com": {"id": "cus_syn_013a9c", "name": "Leila Amiri", "phone": "+44 7700 900128", "city": "Diss"},
    "tom@example.com": {"id": "cus_syn_D18446", "name": "Tom Ash", "phone": "+44 7700 900129", "city": "Rhyl"},
    "freya@example.com": {"id": "cus_syn_64efba", "name": "Freya Dahl", "phone": "+44 7700 900130", "city": "Frome"},
    "musa@example.com": {"id": "cus_syn_843225", "name": "Musa Bello", "phone": "+44 7700 900131", "city": "Selby"},
    "ana@example.com": {"id": "cus_syn_7b68b2", "name": "Ana Costa", "phone": "+44 7700 900132", "city": "Leek"},
    "finn@example.com": {"id": "cus_syn_289fd5", "name": "Finn Olsen", "phone": "+44 7700 900133", "city": "Tring"},
    "rosa@example.com": {"id": "cus_syn_47c00e", "name": "Rosa Conti", "phone": "+44 7700 900134", "city": "Hythe"},
    "karim@example.com": {"id": "cus_syn_A35eb4", "name": "Karim Nasser", "phone": "+44 7700 900135", "city": "Louth"},
    "olga@example.com": {"id": "cus_syn_Edfdb8", "name": "Olga Popov", "phone": "+44 7700 900136", "city": "Bude"},
    "dan@example.com": {"id": "cus_syn_6043de", "name": "Dan Price", "phone": "+44 7700 900137", "city": "Looe"},
    "eva@example.com": {"id": "cus_syn_8dd176", "name": "Eva Horn", "phone": "+44 7700 900138", "city": "Brigg"},
    "luis@example.com": {"id": "cus_syn_F688b1", "name": "Luis Vega", "phone": "+44 7700 900139", "city": "March"},
    "hana@example.com": {"id": "cus_syn_813d71", "name": "Hana Kim", "phone": "+44 7700 900140", "city": "Wick"},
}


def find_customer(email: str) -> dict:
    if email not in CUSTOMERS:
        return {"error": "No customer with that email address"}
    return {"customer": {"email": email, **CUSTOMERS[email]}}


def update_customer(customer_id: str, field: str, value: str) -> dict:
    if customer_id not in {customer["id"] for customer in CUSTOMERS.values()}:
        return {"error": "No customer with that ID"}
    return {"updated": True}
